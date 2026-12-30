import { isAppId, type AppId } from "@thenetwork/platform/apps";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { carriedTrustHoldRecordAllowed, durableStaffHoldCoversApp, durableStaffHoldLiftAllowed } from "@thenetwork/core/rules/staffSafetyService";

export class StaffHoldStateChanged extends Error {}

export interface StaffHoldDecision {
  local: string | null;
  global: string | null;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

function normalizeUuid(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

function cleanToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !CONTROL_CHAR.test(value) && !LONE_SURROGATE.test(value);
}

function validTimestamp(at: number): boolean {
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
}

function normalizeExpectedDecision(expected: unknown): StaffHoldDecision | undefined {
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) return undefined;
  const candidate = expected as Partial<StaffHoldDecision>;
  const local = candidate.local === null ? null : normalizeUuid(candidate.local);
  const global = candidate.global === null ? null : normalizeUuid(candidate.global);
  if (local === undefined || global === undefined) return undefined;
  return { local, global };
}

export async function currentStaffHold(tx: SQL, app: AppId, personId: string): Promise<StaffHoldDecision> {
  const normalizedPersonId = normalizeUuid(personId);
  if (!isAppId(app) || !normalizedPersonId) return { local: null, global: null };
  const rows = await tx<{ app_id: string | null; decision_id: string; released: boolean }[]>`select
      app_id,decision_id,(${app}=any(released_apps)) as released from platform.staff_safety_holds
    where person_id=${normalizedPersonId}::uuid and (app_id=${app} or app_id is null)`;
  const global = rows.find(row => row.app_id === null);
  return {
    local: rows.find(row => row.app_id === app)?.decision_id ?? null,
    global: global && durableStaffHoldCoversApp(false, true, global.released) ? global.decision_id : null,
  };
}

/** The runtime state row is already locked. Dispatch locks the same person before making a peer claim. */
export async function lockStaffHoldOwner(tx: SQL, app: AppId, memberId: string, personId: string): Promise<boolean> {
  const normalizedPersonId = normalizeUuid(personId);
  if (!isAppId(app) || !cleanToken(memberId) || !normalizedPersonId) return false;
  const [live] = await tx`select person.id from platform.people person
    join network.members member on member.person_id=person.id and member.app_id=${app} and member.id=${memberId}
    join platform.memberships membership on membership.person_id=person.id and membership.app_id=${app} and membership.member_id=member.id
    where person.id=${normalizedPersonId}::uuid and person.deleted_at is null
      and membership.state not in ('invited','removed') and member.account_status not in ('invited','removed')
    for update of person`;
  return !!live;
}

export async function recordStaffHold(tx: SQL, app: AppId, memberId: string, personId: string,
  scope: string, decisionId: string, at: number): Promise<void> {
  if ((scope !== "*" && scope !== app) || !normalizeUuid(decisionId) || !validTimestamp(at)
    || !await lockStaffHoldOwner(tx, app, memberId, personId)) throw new StaffHoldStateChanged();
  await writeStaffHold(tx, personId, scope, decisionId, at);
}

/** Caller holds the canonical person row and has rechecked the exact subject authority. */
export async function writeStaffHold(tx: SQL, personId: string, scope: string, decisionId: string, at: number): Promise<void> {
  const normalizedPersonId = normalizeUuid(personId);
  const normalizedDecisionId = normalizeUuid(decisionId);
  if (!normalizedPersonId || !normalizedDecisionId || (scope !== "*" && !isAppId(scope)) || !validTimestamp(at)) {
    throw new StaffHoldStateChanged();
  }
  const [person] = await tx`select id from platform.people where id=${normalizedPersonId}::uuid and deleted_at is null for update`;
  if (!person) throw new StaffHoldStateChanged();
  await tx`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
    values (${normalizedPersonId}::uuid, ${scope === "*" ? null : scope}, ${normalizedDecisionId}::uuid, ${new Date(at)})
    on conflict (person_id, app_id) do update set decision_id=excluded.decision_id, held_at=excluded.held_at, released_apps='{}', origin='staff'`;
}

/** The current Network unit already established a hard hold. Retain only the app restriction. */
export async function recordCarriedTrustHold(tx: SQL, app: AppId, memberId: string, personId: string, at: number): Promise<void> {
  const normalizedPersonId = normalizeUuid(personId);
  if (!validTimestamp(at) || !normalizedPersonId || !await lockStaffHoldOwner(tx, app, memberId, normalizedPersonId)) return;
  await tx`select set_config('app.age_as_of', ${new Date(at).toISOString()}, true)`;
  const [authority] = await tx<{ banned: boolean; staff_held: boolean }[]>`select banned,staff_held from platform.matching_ages
    where app_id=${app} and member_id=${memberId}`;
  if (!carriedTrustHoldRecordAllowed(!!authority, authority?.banned === true, authority?.staff_held === true)) return;
  await tx`insert into platform.staff_safety_holds (person_id,app_id,decision_id,held_at,origin)
    values (${normalizedPersonId}::uuid,${app},gen_random_uuid(),${new Date(at)},'automatic_carryover') on conflict (person_id,app_id) do nothing`;
}

/** A late related-runtime write must still belong to the global decision that requested it. */
export async function checkStaffHoldProjection(tx: SQL, app: AppId, memberId: string, personId: string, decisionId: string, globallyScoped = true): Promise<void> {
  const normalizedDecisionId = normalizeUuid(decisionId);
  if (!normalizedDecisionId || !await lockStaffHoldOwner(tx, app, memberId, personId)) throw new StaffHoldStateChanged();
  const current = await currentStaffHold(tx, app, personId);
  if ((globallyScoped ? current.global : current.local) !== normalizedDecisionId) throw new StaffHoldStateChanged();
}

export async function liftStaffHold(tx: SQL, app: AppId, memberId: string, personId: string,
  expected: StaffHoldDecision, allAppsAuthority: boolean, at = 0): Promise<void> {
  const normalizedPersonId = normalizeUuid(personId);
  const normalizedExpected = normalizeExpectedDecision(expected);
  if (!normalizedPersonId || !normalizedExpected || typeof allAppsAuthority !== "boolean" || !validTimestamp(at)
    || !await lockStaffHoldOwner(tx, app, memberId, normalizedPersonId)) throw new StaffHoldStateChanged();
  const current = await currentStaffHold(tx, app, normalizedPersonId);
  if (current.local !== normalizedExpected.local || current.global !== normalizedExpected.global
    || !durableStaffHoldLiftAllowed(current.global !== null, allAppsAuthority)) throw new StaffHoldStateChanged();
  if (current.local !== null) await tx`delete from platform.staff_safety_holds where person_id=${normalizedPersonId}::uuid and app_id=${app}`;
  if (current.global !== null) {
    await tx`update platform.staff_safety_holds
      set released_apps = case when ${app} = any(released_apps) then released_apps else array_append(released_apps, ${app}) end
      where person_id=${normalizedPersonId}::uuid and app_id is null`;
    await tx`delete from platform.staff_safety_holds h
      where h.person_id=${normalizedPersonId}::uuid and h.app_id is null
        and not exists (select 1 from platform.apps a where not (a.id = any(h.released_apps)))`;
  }
  await tx`update platform.person_safety_quarantine set active=false, cleared_at=${at}
    where person_id=${normalizedPersonId} and active and (${allAppsAuthority} or origin_app=${app})`;
}
