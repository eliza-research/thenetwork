import { createHash } from "node:crypto";
import { baseFieldCopy, baseInterestLimit, baseInterestShareable, baseProfileGrantUsable } from "../../core/src/generated/baseProfileShare.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import type { Membership, PeopleStore } from "../../platform/src/store.ts";
import type { NetworkRuntime } from "./runtime.ts";

const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

const validTimestamp = (at: unknown): at is number =>
  typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
const cleanText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !CONTROL_CHAR.test(value) && !LONE_SURROGATE.test(value);
const validWindow = (from: Date | string | null, to: Date | string | null, now: number): boolean => {
  if (from !== null) {
    const at = new Date(from).getTime();
    if (!Number.isFinite(at) || at > now) return false;
  }
  if (to !== null) {
    const at = new Date(to).getTime();
    if (!Number.isFinite(at) || at <= now) return false;
  }
  return true;
};

const live = (m: Membership | undefined) => !!m && m.state !== "removed" && m.state !== "invited" && m.state !== "restricted" && m.review === null;
const SCOPES = new Set(["matchable", "shareable"]);

interface SourceFacet { kind: string; value: string; tags: (string | null)[] | null; privacy_scope: string; status: string; sensitive: string | null; valid_from: Date | string | null; valid_to: Date | string | null }

interface BaseProfileShareDeps {
  people: Pick<PeopleStore, "shareGrants" | "getMembership">;
  banned(): Promise<boolean>;
  runtimeFor(app: AppId): NetworkRuntime | undefined;
  now: number;
}

export async function applyBaseProfileGrants(d: BaseProfileShareDeps, personId: string, target: { app: AppId; memberId: string; runtime: NetworkRuntime }): Promise<number> {
  if (!validTimestamp(d.now) || !cleanText(personId) || !UUID_RE.test(personId) || !isAppId(target.app) || !cleanText(target.memberId) || target.runtime.app.id !== target.app) return 0;
  const pid = personId.toLowerCase();
  const into = await d.people.getMembership(pid, target.app);
  if (!into || into.app !== target.app || typeof into.personId !== "string" || into.personId.toLowerCase() !== pid || into.memberId !== target.memberId || !live(into)) return 0;
  const banned = await d.banned();
  if (banned) return 0;
  const nowIso = new Date(d.now).toISOString();
  const heldRows = await target.runtime.scoped(async tx => {
    await tx`select set_config('app.age_as_of', ${nowIso}, true)`;
    const [eligible] = await tx<{ ok: number }[]>`select 1 as ok
      from network.members m
      join platform.memberships pm on pm.app_id = m.app_id and pm.member_id = m.id and pm.person_id = m.person_id
      join platform.people p on p.id = pm.person_id
      where m.app_id = ${target.app} and m.id = ${target.memberId} and p.id = ${pid}::uuid and p.deleted_at is null
        and pm.state not in ('removed', 'invited', 'restricted') and pm.review is null
        and m.account_status not in ('removed', 'invited', 'restricted')
        and exists (select 1 from platform.matching_ages a where a.app_id = m.app_id and a.member_id = m.id
          and not a.banned and not a.staff_held and not a.report_held and a.minor_signal_at is null)`;
    if (!eligible) return null;
    return tx<{ value: string }[]>`select value from network.facets where app_id=${target.app} and member_id=${target.memberId}
      and kind='interest'`;
  });
  if (!heldRows) return 0;
  const held = new Set(heldRows.filter(r => typeof r.value === "string").map(r => r.value.trim().toLowerCase()));
  let added = 0;
  for (const grant of await d.people.shareGrants(pid)) {
    if (grant.toApp !== target.app || grant.fromApp === target.app || !isAppId(grant.fromApp) || !Array.isArray(grant.fields)) continue;
    const from = await d.people.getMembership(pid, grant.fromApp);
    const usable = baseProfileGrantUsable(true, grant.revokedAt !== null, live(from), live(into), banned);
    const source = d.runtimeFor(grant.fromApp);
    if (!usable || !from || from.app !== grant.fromApp || typeof from.personId !== "string" || from.personId.toLowerCase() !== pid || !cleanText(from.memberId) || !source || source.app.id !== grant.fromApp) continue;
    const facets = await source.scoped(async tx => {
      await tx`select set_config('app.age_as_of', ${nowIso}, true)`;
      return tx<SourceFacet[]>`select f.kind,f.value,f.tags,f.privacy_scope,f.status,f.sensitive,f.valid_from,f.valid_to
        from network.facets f
        join network.members m on m.app_id=f.app_id and m.id=f.member_id
        join platform.memberships pm on pm.app_id=m.app_id and pm.member_id=m.id and pm.person_id=m.person_id
        join platform.people p on p.id=pm.person_id
        where f.app_id=${grant.fromApp} and f.member_id=${from.memberId} and f.kind='interest'
          and p.id=${pid}::uuid and p.deleted_at is null
          and pm.state not in ('removed','invited','restricted') and pm.review is null
          and m.account_status not in ('removed','invited','restricted')
          and exists (select 1 from platform.matching_ages a where a.app_id=m.app_id and a.member_id=m.id
            and not a.banned and not a.staff_held and not a.report_held and a.minor_signal_at is null)
          and exists (select 1 from platform.share_grants g where g.person_id=p.id and g.from_app=${grant.fromApp} and g.to_app=${target.app}
            and g.revoked_at is null and 'interests'=any(g.fields))
        order by f.valid_from nulls first, f.id`;
    });
    // The limit counts interests this app does not hold yet: already-held
    // (including rejected, whose deterministic share id would conflict on
    // insert) and source-duplicate values must not consume the copy budget.
    const seenValues = new Set<string>();
    const shareable = facets.filter(f => cleanText(f.value) && baseInterestShareable(f.kind === "interest", f.status === "confirmed", !SCOPES.has(f.privacy_scope), f.sensitive !== null,
      validWindow(f.valid_from, f.valid_to, d.now), f.value.trim().length))
      .filter(f => {
        const key = f.value.trim().toLowerCase();
        if (held.has(key) || seenValues.has(key)) return false;
        seenValues.add(key);
        return true;
      })
      .slice(0, Math.max(0, baseInterestLimit - added));
    for (const f of shareable) {
      const value = f.value.trim(), seen = held.has(value.toLowerCase());
      if (baseFieldCopy("BaseInterest", usable, grant.fields.includes("interests"), true, seen) !== "AddSharedValue") continue;
      const tags = (Array.isArray(f.tags) ? f.tags : []).filter((t): t is string => cleanText(t) && !t.includes(":"));
      const id = `${target.memberId}:share:${createHash("sha256").update(`${target.memberId}\n${value.toLowerCase()}`).digest("hex").slice(0, 16)}`;
      const inserted = await target.runtime.scoped(async tx => {
        await tx`select set_config('app.age_as_of', ${nowIso}, true)`;
        return tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
          select ${target.app}, ${id}, ${target.memberId}, 'interest', ${value}, ${tx.array(tags, "TEXT")}, ${f.privacy_scope}, 'said', 'share_grant', 0.8, 'confirmed', ${new Date(d.now)}
          from network.members m
          join platform.memberships pm on pm.app_id=m.app_id and pm.member_id=m.id and pm.person_id=m.person_id
          join platform.people p on p.id=pm.person_id
          where m.app_id=${target.app} and m.id=${target.memberId} and p.id=${pid}::uuid and p.deleted_at is null
            and pm.state not in ('removed','invited','restricted') and pm.review is null
            and m.account_status not in ('removed','invited','restricted')
            and exists (select 1 from platform.matching_ages a where a.app_id=m.app_id and a.member_id=m.id
              and not a.banned and not a.staff_held and not a.report_held and a.minor_signal_at is null)
            and exists (select 1 from platform.share_grants g where g.person_id=p.id and g.from_app=${grant.fromApp} and g.to_app=${target.app}
              and g.revoked_at is null and 'interests'=any(g.fields))
          on conflict (id) do nothing returning id`;
      });
      held.add(value.toLowerCase());
      added += inserted.length;
    }
  }
  return added;
}
