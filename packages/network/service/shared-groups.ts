import { APP_TO_DOMAIN, canBeMatched, canonicalizeLegacyTag, canonicalizeTagInput, privacyScopeForTag, TAG_BY_ID, type MemberId } from "@thenetwork/core";
import { groupLearnsExplicitTag } from "@thenetwork/core/rules/lineRouting";
import { INTERESTS, SKILLS } from "@thenetwork/engine/src/packs/network/vocabulary.ts";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppId, AppInfo } from "@thenetwork/platform/apps";
import type { PeopleStore } from "@thenetwork/platform/store";
import { extractProfile } from "../src/classify.ts";
import type { NetworkRuntime } from "./runtime.ts";
import { isGeneralShareableTag } from "./unified-profile.ts";

export type GroupApp = "friendship" | "love" | "career";
export const GROUP_APPS: readonly GroupApp[] = ["friendship", "love", "career"];

export interface SharedGroupDeps {
  accounts: Accounts;
  people: PeopleStore;
  apps: Record<AppId, AppInfo>;
  runtimeOfMember(app: AppId, memberId: string): Promise<NetworkRuntime | undefined>;
  now(): number;
  log(message: string): void;
}

export const sharedFactTags = (value: string): string[] => {
  const read = extractProfile(value.replace(/_/g, " "));
  return [...read.interests, ...read.skills];
};

/** The person's membership of a group they joined and kept on, or undefined. */
export async function joinedGroup(d: SharedGroupDeps, e164: string, app: GroupApp): Promise<{ memberId: MemberId; personId: string } | undefined> {
  const own = await d.accounts.activeMembership(d.apps[app], { e164, personId: null });
  const domain = APP_TO_DOMAIN[app];
  if (!own || !domain || !(await d.accounts.memberDomains(own.person.id, e164)).enabledDomains.includes(domain)) return undefined;
  return { memberId: own.membership.memberId as MemberId, personId: own.person.id };
}

const spoken = (tag: string) => canonicalizeTagInput(tag.replace(/_/g, " "))?.tagId;
/** One interest or skill under each of its names: the word that the Network learns and the id in the tag list. */
function everyName(tags: readonly string[]): string[] {
  const named = new Set(tags);
  const known = [...INTERESTS, ...SKILLS].map(x => x.tag).filter(tag => [tag, canonicalizeLegacyTag(tag), spoken(tag)].some(name => !!name && named.has(name)));
  return [...new Set([...tags, ...known.flatMap(tag => [tag, canonicalizeLegacyTag(tag) ?? tag])])];
}

/** Explicit tag ids that the member did NOT mark private (`agent_private`) in `rt`. */
async function notPrivateTags(rt: NetworkRuntime, memberId: string, tagIds: readonly string[]): Promise<string[]> {
  if (!tagIds.length) return [];
  const rows = await rt.scoped(tx => tx<{ value: string; tags: string[] }[]>`select value, tags from network.facets
    where app_id = ${rt.app.id} and member_id = ${memberId} and kind in ('interest', 'skill') and privacy_scope = 'agent_private'`);
  if (!rows.length) return [...tagIds];
  const hidden = new Set(everyName(rows.flatMap(row => [
    ...row.tags,
    ...sharedFactTags(row.value),
    row.value.trim().toLowerCase().replace(/[\s-]+/g, "_"),
  ])));
  return tagIds.filter(tagId => !everyName([tagId]).some(name => hidden.has(name)));
}

/**
 * Shares ONLY explicitly added tags (`add tag <interest>` or structured explicit tag adds)
 * from `sourceApp` to the member's other joined, enabled groups.
 * Never copies free-text conversation or `about` notes. Enforces adult age, no minor signal,
 * no safety hold, active membership / enabled domain, lane tag ontology, and private-fact guards.
 */
export async function shareExplicitTagsWithGroups(
  d: SharedGroupDeps,
  sourceApp: AppId,
  e164: string,
  tagIds: readonly string[],
): Promise<GroupApp[]> {
  const unique = [...new Set(tagIds.filter(id => TAG_BY_ID.has(id)))];
  if (!unique.length) return [];
  const source = await d.accounts.activeMembership(d.apps[sourceApp], { e164, personId: null });
  const sourceRt = source && await d.runtimeOfMember(sourceApp, source.membership.memberId);
  if (!source || !sourceRt) return [];
  const { person, membership } = source;
  const adult = canBeMatched(await d.accounts.lowestAge(e164, person)) && !(await d.people.minorSignalOpen(person.id));
  const held = await d.accounts.hasActiveSafetyHoldOrQuarantine(person.id);
  if (!adult || held) return [];
  const shareableFromSource = new Set(await notPrivateTags(sourceRt, membership.memberId, unique));
  if (!shareableFromSource.size) return [];

  const nowDate = new Date(d.now());
  const sharedTo: GroupApp[] = [];
  for (const app of GROUP_APPS) {
    if (app === sourceApp) continue;
    const own = await joinedGroup(d, e164, app);
    const lane = own && await d.runtimeOfMember(app, own.memberId);
    if (!own || !lane) continue;
    const nonPrivateInLane = new Set(await notPrivateTags(lane, own.memberId, [...shareableFromSource]));
    const allowed = unique.filter(tagId => groupLearnsExplicitTag({
      activeSource: true,
      explicitTag: true,
      joined: true,
      adult,
      held,
      stopped: false,
      laneAllowed: isGeneralShareableTag(tagId, app, false),
      privateFact: !shareableFromSource.has(tagId) || !nonPrivateInLane.has(tagId),
    }));
    if (!allowed.length) continue;
    const learned = await lane.unitOfWork(n => {
      if (!n.learnSharedTags(own.memberId, allowed)) return false;
      lane.unit.memberCommand = async tx => {
        for (const tagId of allowed) {
          const node = TAG_BY_ID.get(tagId)!;
          await tx`insert into network.entity_tags
              (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
            values (${app}, ${own.memberId}, 'member', ${own.memberId}, ${node.id}, ${node.facet}, 'has', 'soft', ${privacyScopeForTag(node.id)}, 'explicit_user', 1000, true, ${nowDate}, ${nowDate})
            on conflict (app_id, entity_type, entity_id, tag_id, polarity) do update set
              confirmed_by_member = true, provenance = 'explicit_user', confidence_pm = 1000, updated_at = excluded.updated_at`;
        }
      };
      return true;
    }).catch(e => {
      d.log(`[groups] explicit tags not learned (${lane.id}): ${(e as Error).message}`);
      return false;
    });
    if (learned) sharedTo.push(app);
  }
  return sharedTo;
}

/** The person removed a tag or a fact, or made it private: every live app of the person drops it. `keep`: the app that made the edit itself. */
export async function dropSharedTags(d: SharedGroupDeps, personId: string, tags: readonly string[], keep?: AppId): Promise<void> {
  const memberships = (await d.people.memberships(personId)).filter(m => m.state !== "removed" && m.state !== "invited");
  if (!tags.length || !memberships.length) return;
  const names = everyName(tags);
  const values = names.map(name => name.replace(/_/g, " "));
  for (const m of memberships) {
    const rt = m.app === keep ? undefined : await d.runtimeOfMember(m.app, m.memberId);
    if (!rt) continue;
    await rt.unitOfWork(n => {
      n.unlearn(m.memberId as MemberId, names);
      rt.unit.memberCommand = async tx => {
        await tx`delete from network.entity_tags where app_id = ${m.app} and member_id = ${m.memberId} and entity_type = 'member' and tag_id = any(${tx.array(names, "TEXT")})`;
        await tx`delete from network.facets where app_id = ${m.app} and member_id = ${m.memberId} and kind in ('interest', 'skill') and provenance = 'said' and lower(value) = any(${tx.array(values, "TEXT")})`;
        for (const name of names) await rt.clearMemberTagProjections(tx, m.memberId as MemberId, name);
      };
    }).catch(e => d.log(`[groups] fact not removed (${rt.id}): ${(e as Error).message}`));
  }
}
