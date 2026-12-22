import { createHash } from "node:crypto";
import { canBeMatched, type City } from "@thenetwork/core";
import {
  isProtectedCulturalFacet,
  isTagAllowedInContext,
  privacyScopeForTag,
  TAG_BY_ID,
  TAG_FACET_TO_SPEC,
  type TagLaneContext,
} from "../../core/src/tags/ontology.ts";
import { homeCityOf } from "@thenetwork/platform/accounts";
import type { AppId } from "@thenetwork/platform/apps";
import type { Membership, PeopleStore } from "@thenetwork/platform/store";
import type { NetworkRuntime } from "./runtime.ts";

export interface SharedInterestFacet {
  value: string;
  tags: string[];
  privacyScope: "matchable" | "shareable";
}

export interface SharedAvailabilityFacet {
  value: string;
  tags: string[];
}

export interface SharedNuanceFacet {
  topicKey: string;
  value: string;
  tags: string[];
  privacyScope: "matchable" | "shareable";
}

export interface SharedBaseProfile {
  firstName: string | null;
  homeCity?: City;
  neighborhood?: string;
  about?: string;
  redLines: string[];
  quietHours?: [number, number];
  availability?: SharedAvailabilityFacet;
  interests: SharedInterestFacet[];
  generalTags: string[];
  nuanceNotes?: SharedNuanceFacet[];
}

export interface UnifiedProfileDeps {
  people: Pick<PeopleStore, "memberships" | "getMembership" | "putMembership">;
  runtimeOfMember(app: AppId, memberId: string): Promise<NetworkRuntime | undefined>;
  runtimeFor(app: AppId): NetworkRuntime | undefined;
  now: () => number;
  log?: (msg: string) => void;
}

const SHAREABLE_SCOPES = new Set(["matchable", "shareable"]);
const LANE_ONLY_FACET_PREFIXES = ["love:", "dating:", "romance:", "career:employer:", "career:verified", "career:company:"];

const isLiveMembership = (m: Membership | undefined): m is Membership =>
  !!m && m.state !== "removed" && m.state !== "invited" && m.state !== "restricted";

const laneContextForApp = (app: AppId): TagLaneContext =>
  app === "love" ? "Love" : app === "career" ? "Hire" : "Friend";

const isGeneralShareableTag = (tagId: string, targetApp: AppId, minor: boolean): boolean => {
  const node = TAG_BY_ID.get(tagId);
  if (!node) return false;
  if (node.sensitive || node.adultSubstance || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) return false;
  if (LANE_ONLY_FACET_PREFIXES.some(prefix => tagId.startsWith(prefix))) return false;
  return isTagAllowedInContext(node.id, laneContextForApp(targetApp), "soft", "explicit_user", minor, false);
};

const isGeneralInterestValue = (value: string, tags: readonly string[] | null): boolean => {
  if (!value.trim() || value.trim().length < 2) return false;
  if ((tags ?? []).some(t => LANE_ONLY_FACET_PREFIXES.some(p => t.startsWith(p)))) return false;
  return true;
};

const parseQuietHoursTuple = (raw: unknown): [number, number] | undefined => {
  if (!Array.isArray(raw) || raw.length !== 2) return undefined;
  const [start, end] = raw;
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) return undefined;
  return [start, end];
};

/**
 * Collects the unified person-level base profile across all live memberships of `personId`.
 * Never reads or leaks lane-private data (dating photos, ratings, orientation, love zip, employer verifications).
 */
export async function collectSharedBaseProfile(
  deps: UnifiedProfileDeps,
  personId: string,
  excludeApp?: AppId,
): Promise<SharedBaseProfile> {
  const memberships = (await deps.people.memberships(personId)).filter(isLiveMembership);
  // Prefer non-love/non-career base bio first so dating-specific wording never leaks into friendship/work.
  const ordered = [...memberships].sort((a, b) => {
    const rank = (app: AppId) => (app === "ntwrk" ? 0 : app === "friendship" ? 1 : app === "career" ? 2 : 3);
    return rank(a.app) - rank(b.app);
  });

  let firstName: string | null = null;
  let homeCity: City | undefined;
  let neighborhood: string | undefined;
  let about: string | undefined;
  const redLineSet = new Set<string>();
  let quietHours: [number, number] | undefined;
  let availability: SharedAvailabilityFacet | undefined;
  const seenInterests = new Set<string>();
  const interests: SharedInterestFacet[] = [];
  const generalTagSet = new Set<string>();
  const seenNuanceKeys = new Set<string>();
  const nuanceNotes: SharedNuanceFacet[] = [];
  const now = deps.now();

  for (const m of ordered) {
    if (excludeApp && m.app === excludeApp) continue;
    if (!firstName && m.firstName?.trim()) firstName = m.firstName.trim();
    if (!homeCity) homeCity = homeCityOf(m.profile.homeCity);
    if (!neighborhood && typeof m.profile.neighborhood === "string" && m.profile.neighborhood.trim()) {
      neighborhood = m.profile.neighborhood.trim();
    }
    // Keep love-only bios inside love; share general bios from hub/friendship/career.
    if (!about && m.app !== "love" && typeof m.profile.about === "string" && m.profile.about.trim()) {
      about = m.profile.about.trim();
    }
    if (Array.isArray(m.profile.redLines)) {
      for (const rl of m.profile.redLines) {
        if (typeof rl === "string" && rl.trim()) redLineSet.add(rl.trim().toLowerCase());
      }
    }

    const rt = (await deps.runtimeOfMember(m.app, m.memberId)) ?? deps.runtimeFor(m.app);
    if (!rt) continue;

    try {
      await rt.scoped(async tx => {
        const [memberRow] = await tx<{ prefs: Record<string, unknown> | null; home_area: string | null }[]>`
          select prefs, home_area from network.members where app_id = ${m.app} and id = ${m.memberId}`;
        if (!neighborhood && memberRow?.home_area?.trim()) {
          neighborhood = memberRow.home_area.trim();
        }
        const savedQh = parseQuietHoursTuple(memberRow?.prefs?.quietHours);
        if (!quietHours && savedQh && (savedQh[0] !== 21 || savedQh[1] !== 9)) {
          quietHours = savedQh;
        }

        const boundaryRows = await tx<{ tags: string[] | null }[]>`
          select tags from network.facets
          where app_id = ${m.app} and member_id = ${m.memberId} and kind = 'boundary'
            and status = 'confirmed' and (valid_to is null or valid_to > ${new Date(now)})`;
        for (const r of boundaryRows) {
          for (const tag of r.tags ?? []) {
            if (typeof tag === "string" && tag.trim()) redLineSet.add(tag.trim().toLowerCase());
          }
        }

        if (!availability) {
          const [availRow] = await tx<{ value: string; tags: string[] | null }[]>`
            select value, tags from network.facets
            where app_id = ${m.app} and member_id = ${m.memberId} and kind = 'availability_pattern'
              and status = 'confirmed' and (valid_to is null or valid_to > ${new Date(now)})
            order by observed_at desc nulls last, valid_from desc nulls last limit 1`;
          if (availRow?.value?.trim()) {
            availability = { value: availRow.value.trim(), tags: (availRow.tags ?? []).filter(Boolean) };
          }
        }

        const interestRows = await tx<{ value: string; tags: string[] | null; privacy_scope: string }[]>`
          select value, tags, privacy_scope from network.facets
          where app_id = ${m.app} and member_id = ${m.memberId} and kind = 'interest'
            and status = 'confirmed' and sensitive is null
            and (valid_to is null or valid_to > ${new Date(now)})
          order by valid_from nulls first, id limit 24`;
        for (const r of interestRows) {
          if (!SHAREABLE_SCOPES.has(r.privacy_scope)) continue;
          if (!isGeneralInterestValue(r.value, r.tags)) continue;
          const norm = r.value.trim().toLowerCase();
          if (seenInterests.has(norm)) continue;
          seenInterests.add(norm);
          interests.push({
            value: r.value.trim(),
            tags: (r.tags ?? []).filter(t => !t.includes(":")),
            privacyScope: r.privacy_scope === "shareable" ? "shareable" : "matchable",
          });
        }

        const tagRows = await tx<{ tag_id: string }[]>`
          select distinct tag_id from network.entity_tags
          where app_id = ${m.app} and member_id = ${m.memberId} and entity_type = 'member'
            and polarity = 'has' and confirmed_by_member = true`;
        for (const r of tagRows) {
          if (TAG_BY_ID.has(r.tag_id)) generalTagSet.add(r.tag_id);
        }

        const nuanceRows = await tx<{ id: string; value: string; tags: string[] | null; privacy_scope: string }[]>`
          select id, value, tags, privacy_scope from network.facets
          where app_id = ${m.app} and member_id = ${m.memberId} and kind = 'preference'
            and status = 'confirmed' and sensitive is null
            and 'nuance:v1' = any(tags)
            and (valid_to is null or valid_to > ${new Date(now)})
          order by observed_at desc nulls last, id limit 24`;
        for (const r of nuanceRows) {
          if (!SHAREABLE_SCOPES.has(r.privacy_scope)) continue;
          const tags = (r.tags ?? []).filter(Boolean);
          if (!isGeneralInterestValue(r.value, tags)) continue;
          const keyTag = tags.find(t => t.startsWith("nuance:key:"));
          const topicKey = keyTag ? keyTag.slice(11) : r.value.trim().toLowerCase();
          if (seenNuanceKeys.has(topicKey)) continue;
          seenNuanceKeys.add(topicKey);
          nuanceNotes.push({
            topicKey,
            value: r.value.trim(),
            tags,
            privacyScope: r.privacy_scope === "shareable" ? "shareable" : "matchable",
          });
        }
      });
    } catch (e) {
      deps.log?.(`[unified-profile] read skipped for ${m.app}: ${(e as Error).message}`);
    }
  }

  return {
    firstName,
    ...(homeCity ? { homeCity } : {}),
    ...(neighborhood ? { neighborhood } : {}),
    ...(about ? { about } : {}),
    redLines: [...redLineSet].sort(),
    ...(quietHours ? { quietHours } : {}),
    ...(availability ? { availability } : {}),
    interests: interests.slice(0, 20),
    generalTags: [...generalTagSet].sort(),
    ...(nuanceNotes.length ? { nuanceNotes: nuanceNotes.slice(0, 24) } : {}),
  };
}

/**
 * Applies the person's shared base profile onto a target lane membership + runtime row so
 * enabling a new door never starts with a blank profile or re-asks basic details.
 */
export async function syncSharedProfileToTarget(
  deps: UnifiedProfileDeps,
  personId: string,
  target: { app: AppId; memberId: string; runtime: NetworkRuntime; age: number },
  base?: SharedBaseProfile,
): Promise<void> {
  const shared = base ?? await collectSharedBaseProfile(deps, personId, target.app);
  const membership = await deps.people.getMembership(personId, target.app);
  if (!isLiveMembership(membership) || membership.memberId !== target.memberId) return;

  const now = deps.now();
  const nowDate = new Date(now);
  const minor = !canBeMatched(target.age);

  // 1. Merge shared metadata into platform.memberships (preserving target-specific overrides).
  const nextProfile: Record<string, unknown> = { ...membership.profile };
  let membershipChanged = false;
  const nextFirstName = membership.firstName?.trim() || shared.firstName || null;
  if (nextFirstName !== membership.firstName) membershipChanged = true;
  if (!homeCityOf(nextProfile.homeCity) && shared.homeCity) {
    nextProfile.homeCity = shared.homeCity;
    membershipChanged = true;
  }
  if (!nextProfile.neighborhood && shared.neighborhood) {
    nextProfile.neighborhood = shared.neighborhood;
    membershipChanged = true;
  }
  if (!nextProfile.about && shared.about) {
    nextProfile.about = shared.about;
    membershipChanged = true;
  }
  if (shared.redLines.length > 0) {
    const existingRedLines = Array.isArray(nextProfile.redLines)
      ? nextProfile.redLines.filter((x): x is string => typeof x === "string")
      : [];
    const mergedRedLines = [...new Set([...existingRedLines, ...shared.redLines])].sort();
    if (mergedRedLines.length !== existingRedLines.length || mergedRedLines.some((v, i) => v !== existingRedLines[i])) {
      nextProfile.redLines = mergedRedLines;
      membershipChanged = true;
    }
  }
  if (membershipChanged) {
    await deps.people.putMembership({ ...membership, firstName: nextFirstName, profile: nextProfile });
  }

  // 2. Sync shared preferences, red lines, availability, general interests & tags into the target runtime.
  await target.runtime.scoped(async tx => {
    if (shared.quietHours) {
      const patch = { quietHours: shared.quietHours };
      await tx`update network.members set prefs = coalesce(prefs, '{}'::jsonb) || ${patch}::jsonb
        where app_id = ${target.app} and id = ${target.memberId}`;
    }
    if (shared.neighborhood) {
      await tx`update network.members set home_area = coalesce(home_area, ${shared.neighborhood})
        where app_id = ${target.app} and id = ${target.memberId}`;
    }

    for (const tag of shared.redLines) {
      const facetId = `${target.memberId}:shared:redline:${tag}`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
        values (${target.app}, ${facetId}, ${target.memberId}, 'boundary', ${tag}, ${tx.array([tag], "TEXT")}, 'agent_private', 'said', 'shared_profile', 'confirmed', 1, ${nowDate}, ${nowDate})
        on conflict (id) do update set value = excluded.value, tags = excluded.tags, status = 'confirmed', valid_to = null, observed_at = ${nowDate}`;
    }

    if (shared.availability) {
      const facetId = `${target.memberId}:shared:availability`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
        values (${target.app}, ${facetId}, ${target.memberId}, 'availability_pattern', ${shared.availability.value}, ${tx.array(shared.availability.tags, "TEXT")}, 'agent_private', 'said', 'shared_profile', 'confirmed', 1, ${nowDate}, ${nowDate})
        on conflict (id) do update set value = excluded.value, tags = excluded.tags, status = 'confirmed', valid_to = null, observed_at = ${nowDate}`;
    }

    const heldInterests = new Set(
      (await tx<{ value: string }[]>`select value from network.facets where app_id = ${target.app} and member_id = ${target.memberId} and kind = 'interest'`)
        .map(r => r.value.trim().toLowerCase()),
    );
    for (const item of shared.interests) {
      if (heldInterests.has(item.value.toLowerCase())) continue;
      const facetId = `${target.memberId}:shared:interest:${createHash("sha256").update(`${target.memberId}\n${item.value.toLowerCase()}`).digest("hex").slice(0, 16)}`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
        values (${target.app}, ${facetId}, ${target.memberId}, 'interest', ${item.value}, ${tx.array(item.tags, "TEXT")}, ${item.privacyScope}, 'said', 'shared_profile', 'confirmed', 0.85, ${nowDate}, ${nowDate})
        on conflict (id) do nothing`;
      heldInterests.add(item.value.toLowerCase());
    }

    for (const tagId of shared.generalTags) {
      if (!isGeneralShareableTag(tagId, target.app, minor)) continue;
      const node = TAG_BY_ID.get(tagId)!;
      await tx`insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
        values (${target.app}, ${target.memberId}, 'member', ${target.memberId}, ${node.id}, ${node.facet}, 'has', 'soft', ${privacyScopeForTag(node.id)}, 'explicit_user', 1000, true, ${nowDate}, ${nowDate})
        on conflict (app_id, entity_type, entity_id, tag_id, polarity) do nothing`;
    }

    if (!minor && shared.nuanceNotes?.length) {
      for (const note of shared.nuanceNotes) {
        if (!SHAREABLE_SCOPES.has(note.privacyScope)) continue;
        const facetId = `${target.memberId}:nuance:${note.topicKey}`;
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
          values (${target.app}, ${facetId}, ${target.memberId}, 'preference', ${note.value}, ${tx.array(note.tags, "TEXT")}, ${note.privacyScope}, 'said', 'chat', 'confirmed', 0.9, ${nowDate}, ${nowDate})
          on conflict (id) do update set value = excluded.value, tags = excluded.tags, privacy_scope = excluded.privacy_scope, status = 'confirmed', valid_to = null, observed_at = ${nowDate}
          where network.facets.app_id = ${target.app}`;
      }
    }
  });
}

export interface SharedProfileMutation {
  about?: string;
  homeCity?: City;
  neighborhood?: string;
  redLines?: { values: readonly string[]; mode: "merge" | "replace" };
  quietHours?: [number, number];
  availability?: SharedAvailabilityFacet;
  addTags?: readonly string[];
  removeTags?: readonly string[];
  nuanceNotes?: readonly SharedNuanceFacet[];
  removeNuanceTopicKeys?: readonly string[];
  clearNuanceNotes?: boolean;
}

/**
 * Propagates a person-level shared base profile update (bio, red lines, quiet hours,
 * availability, home city, general tags) from `sourceApp` to all other active lanes of `personId`.
 */
export async function propagateSharedUpdateToEnabledLanes(
  deps: UnifiedProfileDeps,
  personId: string,
  sourceApp: AppId,
  age: number,
  update: SharedProfileMutation,
): Promise<void> {
  const memberships = (await deps.people.memberships(personId)).filter(m => isLiveMembership(m) && m.app !== sourceApp);
  if (!memberships.length) return;
  const now = deps.now();
  const nowDate = new Date(now);
  const minor = !canBeMatched(age);

  for (const m of memberships) {
    const rt = (await deps.runtimeOfMember(m.app, m.memberId)) ?? deps.runtimeFor(m.app);
    if (!rt) continue;

    // Update membership JSONB fields (about, homeCity, neighborhood, redLines).
    const nextProfile: Record<string, unknown> = { ...m.profile };
    let changed = false;
    const hasOwnAbout = typeof nextProfile.about === "string" && nextProfile.about.trim().length > 0;
    if (update.about && sourceApp !== "love" && m.app !== "love" && !hasOwnAbout) {
      nextProfile.about = update.about;
      changed = true;
    }
    if (update.homeCity) {
      nextProfile.homeCity = update.homeCity;
      changed = true;
    }
    if (update.neighborhood) {
      nextProfile.neighborhood = update.neighborhood;
      changed = true;
    }
    if (update.redLines) {
      const prior = Array.isArray(nextProfile.redLines)
        ? nextProfile.redLines.filter((x): x is string => typeof x === "string")
        : [];
      const incoming = update.redLines.values.map(v => v.trim().toLowerCase()).filter(Boolean);
      const nextRedLines = update.redLines.mode === "replace"
        ? [...new Set(incoming)].sort()
        : [...new Set([...prior, ...incoming])].sort();
      nextProfile.redLines = nextRedLines;
      changed = true;
    }
    if (changed) {
      await deps.people.putMembership({ ...m, profile: nextProfile }).catch(() => {});
    }

    await rt.scoped(async tx => {
      if (update.quietHours) {
        const patch = { quietHours: update.quietHours };
        await tx`update network.members set prefs = coalesce(prefs, '{}'::jsonb) || ${patch}::jsonb
          where app_id = ${m.app} and id = ${m.memberId}`;
      }
      if (update.neighborhood) {
        await tx`update network.members set home_area = ${update.neighborhood}
          where app_id = ${m.app} and id = ${m.memberId}`;
      }
      if (update.redLines) {
        if (update.redLines.mode === "replace") {
          await tx`delete from network.facets where app_id = ${m.app} and member_id = ${m.memberId} and kind = 'boundary'
            and (id like ${`${m.memberId}:mcp:redline:%`} or id like ${`${m.memberId}:shared:redline:%`})`;
        }
        for (const tag of update.redLines.values) {
          const clean = tag.trim().toLowerCase();
          if (!clean) continue;
          const facetId = `${m.memberId}:shared:redline:${clean}`;
          await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
            values (${m.app}, ${facetId}, ${m.memberId}, 'boundary', ${clean}, ${tx.array([clean], "TEXT")}, 'agent_private', 'said', 'shared_profile', 'confirmed', 1, ${nowDate}, ${nowDate})
            on conflict (id) do update set value = excluded.value, tags = excluded.tags, status = 'confirmed', valid_to = null, observed_at = ${nowDate}`;
        }
      }
      if (update.availability) {
        const facetId = `${m.memberId}:shared:availability`;
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
          values (${m.app}, ${facetId}, ${m.memberId}, 'availability_pattern', ${update.availability.value}, ${tx.array(update.availability.tags, "TEXT")}, 'agent_private', 'said', 'shared_profile', 'confirmed', 1, ${nowDate}, ${nowDate})
          on conflict (id) do update set value = excluded.value, tags = excluded.tags, status = 'confirmed', valid_to = null, observed_at = ${nowDate}`;
      }
      if (update.removeTags?.length) {
        const ids = update.removeTags.filter(id => isGeneralShareableTag(id, m.app, minor) || TAG_BY_ID.has(id));
        if (ids.length) {
          await tx`delete from network.entity_tags where app_id = ${m.app} and member_id = ${m.memberId}
            and entity_type = 'member' and tag_id = any(${tx.array(ids, "TEXT")})`;
        }
      }
      if (update.addTags?.length) {
        for (const tagId of update.addTags) {
          if (!isGeneralShareableTag(tagId, m.app, minor)) continue;
          const node = TAG_BY_ID.get(tagId)!;
          await tx`insert into network.entity_tags
              (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
            values (${m.app}, ${m.memberId}, 'member', ${m.memberId}, ${node.id}, ${node.facet}, 'has', 'soft', ${privacyScopeForTag(node.id)}, 'explicit_user', 1000, true, ${nowDate}, ${nowDate})
            on conflict (app_id, entity_type, entity_id, tag_id, polarity) do update set
              confirmed_by_member = true, provenance = 'explicit_user', confidence_pm = 1000, updated_at = excluded.updated_at`;
        }
      }
      if (update.clearNuanceNotes) {
        await tx`delete from network.facets where app_id = ${m.app} and member_id = ${m.memberId}
          and kind = 'preference' and 'nuance:v1' = any(tags)`;
      } else {
        if (update.removeNuanceTopicKeys?.length) {
          const ids = update.removeNuanceTopicKeys.map(k => `${m.memberId}:nuance:${k}`);
          await tx`delete from network.facets where app_id = ${m.app} and member_id = ${m.memberId}
            and id = any(${tx.array(ids, "TEXT")})`;
        }
        if (!minor && update.nuanceNotes?.length) {
          for (const note of update.nuanceNotes) {
            if (!SHAREABLE_SCOPES.has(note.privacyScope)) continue;
            const facetId = `${m.memberId}:nuance:${note.topicKey}`;
            await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
              values (${m.app}, ${facetId}, ${m.memberId}, 'preference', ${note.value}, ${tx.array(note.tags, "TEXT")}, ${note.privacyScope}, 'said', 'chat', 'confirmed', 0.9, ${nowDate}, ${nowDate})
              on conflict (id) do update set value = excluded.value, tags = excluded.tags, privacy_scope = excluded.privacy_scope, status = 'confirmed', valid_to = null, observed_at = ${nowDate}
              where network.facets.app_id = ${m.app}`;
          }
        }
      }
    }).catch(e => deps.log?.(`[unified-profile] propagate to ${m.app} skipped: ${(e as Error).message}`));
  }
}
