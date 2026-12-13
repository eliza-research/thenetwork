import { isTagAllowedInContext, maxActiveTagsPerMember, privacyScopeForTag, TAG_BY_ID, type StructuredTagRecord } from "@thenetwork/core";
import type { LaneTagSave } from "../../platform/src/api.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";

export function lanesHost(tx: SQL, personId?: string) {
  return tx`select h.app_id, h.profile->'lanesPreferences' as preferences
    from platform.memberships h
    where h.person_id = ${personId ?? tx`m.person_id`} and h.state not in ('removed', 'invited')
      and jsonb_typeof(h.profile->'lanesPreferences') = 'object'
    order by h.app_id limit 1`;
}

export function publicLaneTags(saved: unknown, app: string, minor: boolean): StructuredTagRecord[] {
  if (!Array.isArray(saved)) return [];
  const lane = app === "slop" ? "Date" : app === "peon" ? "Hire" : "Friend";
  const tags: StructuredTagRecord[] = [];
  for (const id of new Set(saved.slice(0, maxActiveTagsPerMember))) {
    const node = typeof id === "string" ? TAG_BY_ID.get(id) : undefined;
    if (!node || node.sensitive || node.adultSubstance || privacyScopeForTag(node.id) !== "matchable"
      || !isTagAllowedInContext(node.id, lane, "soft", "explicit_user", minor, false)) continue;
    tags.push({
      tagId: node.id, facet: node.facet, polarity: "has", filterMode: "soft", privacyScope: "matchable",
      provenance: "explicit_user", confidencePm: 1000, confirmedByMember: true,
    });
  }
  return tags;
}

export async function removePublicLaneTags(tx: SQL, personId: string, ids: string[]): Promise<void> {
  await tx`update platform.memberships m set profile = jsonb_set(m.profile, '{lanesPreferences,publicTags}',
      (m.profile#>'{lanesPreferences,publicTags}') - ${tx.array(ids, "TEXT")})
    from (${lanesHost(tx, personId)}) host
    where m.person_id = ${personId} and m.app_id = host.app_id
      and jsonb_typeof(m.profile#>'{lanesPreferences,publicTags}') = 'array'
      and (m.profile#>'{lanesPreferences,publicTags}') ?| ${tx.array(ids, "TEXT")}`;
}

type MemberTagRow = { tag_id: string; polarity: string; public: boolean };

async function memberTagRows(tx: SQL, app: string, memberId: string): Promise<MemberTagRow[]> {
  return tx<MemberTagRow[]>`select tag_id, polarity,
      confirmed_by_member and provenance = 'explicit_user' and privacy_scope = 'matchable' and polarity = 'has' as public
    from network.entity_tags where app_id = ${app} and member_id = ${memberId} and entity_type = 'member'
    order by tag_id, polarity`;
}

const tagKeys = (rows: MemberTagRow[], publicTags: readonly string[]) =>
  new Set([...rows.map(r => `${r.polarity}:${r.tag_id}`), ...publicTags.map(id => `has:${id}`)]);

export async function memberTagSlots(tx: SQL, app: string, memberId: string) {
  const [member] = await tx<{ person_id: string | null }[]>`select person_id from network.members
    where app_id=${app} and id=${memberId} for update`;
  const [host] = member?.person_id
    ? await tx<{ preferences: { publicTags?: unknown } }[]>`${lanesHost(tx, member.person_id)} for update`
    : [];
  const saved = publicLaneTags(host?.preferences.publicTags, app, false);
  const keys = tagKeys(await memberTagRows(tx, app, memberId), saved.map(t => t.tagId));
  return (id: string, polarity = "has") => {
    const key = `${polarity}:${id}`;
    if (keys.has(key)) return true;
    if (keys.size >= maxActiveTagsPerMember) return false;
    keys.add(key);
    return true;
  };
}

export async function memberLaneTags(tx: SQL, app: string, personId: string, adult: boolean, save?: LaneTagSave) {
  const write = save && "host" in save;
  const [member] = await tx<{ id: string }[]>`select id from network.members
    where app_id=${app} and person_id=${personId} and account_status not in ('invited','removed','restricted')
    ${write ? tx`for update` : tx``}`;
  const [host] = await tx<{ preferences: { publicTags?: unknown; exchangeEnabled?: boolean } }[]>`
    ${lanesHost(tx, personId)} ${write ? tx`for update` : tx``}`;
  const rows = member ? await memberTagRows(tx, app, member.id) : [];
  const explicit = publicLaneTags(rows.filter(r => r.public).map(r => r.tag_id), app, !adult).map(t => t.tagId);
  const saved = host?.preferences.publicTags;
  const previous = Array.isArray(saved) ? saved.filter((x): x is string => typeof x === "string") : [];
  const current = [...new Set([...previous, ...explicit])];
  if (!save) return current;
  const next = save.tags ?? current;
  const shared = next.filter(id => previous.includes(id) || !explicit.includes(id));
  const removed = explicit.filter(id => !next.includes(id));
  if (save.tags) {
    const retained = rows.filter(r => !r.public || !removed.includes(r.tag_id));
    const desired = tagKeys(retained, shared);
    if (desired.size > maxActiveTagsPerMember && desired.size > tagKeys(rows, previous).size) return null;
  }
  if ("validateOnly" in save) return next;
  if (member && removed.length) await tx`delete from network.entity_tags
      where app_id=${app} and member_id=${member.id} and entity_type='member' and polarity='has'
        and confirmed_by_member and privacy_scope='matchable' and provenance='explicit_user'
        and tag_id=any(${tx.array(removed, "TEXT")})`;
  const prefs = {
    ...(adult ? { exchangeEnabled: save.exchangeEnabled ?? host?.preferences.exchangeEnabled === true } : {}),
    publicTags: shared,
  };
  const stored = await tx`update platform.memberships set profile=jsonb_set(profile, '{lanesPreferences}', ${prefs}::jsonb)
    where person_id=${personId} and app_id=${save.host} and state not in ('removed','invited') returning app_id`;
  if (!stored.length) throw new Error("Member preferences are unavailable");
  return next;
}

export async function saveExplicitTag(tx: SQL, app: string, memberId: string, node: { id: string; facet: string }, at: Date) {
  await tx`insert into network.entity_tags
      (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
    values (${app}, ${memberId}, 'member', ${memberId}, ${node.id}, ${node.facet}, 'has', 'soft', ${privacyScopeForTag(node.id)}, 'explicit_user', 1000, true, ${at}, ${at})
    on conflict (app_id, entity_type, entity_id, tag_id, polarity) do update set
      confirmed_by_member=true, provenance='explicit_user', confidence_pm=1000, updated_at=excluded.updated_at`;
}
