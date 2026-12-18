import type { SQL } from "../../core/src/runtime/postgres.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import { lockStaffHoldOwner, StaffHoldStateChanged, writeStaffHold } from "./staff-safety-holds.ts";

interface ReportOrigin { app: AppId; runtime: string }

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

function validOrigin(origin: unknown): origin is ReportOrigin {
  if (!origin || typeof origin !== "object" || Array.isArray(origin)) return false;
  const candidate = origin as Partial<ReportOrigin>;
  if (!isAppId(candidate.app) || !cleanToken(candidate.runtime)) return false;
  if (!candidate.runtime.startsWith(`${candidate.app}:`)) return false;
  const remainder = candidate.runtime.slice(candidate.app.length + 1);
  return cleanToken(remainder) && !/\s/u.test(remainder) && remainder.split(":").every(part => part.length > 0);
}

export async function carryReportRestrictions(tx: SQL, origin: ReportOrigin, memberId: string, personId: string,
  reportIds: readonly string[]): Promise<void> {
  const normalizedPersonId = normalizeUuid(personId);
  const validReports = Array.isArray(reportIds) ? [...new Set(reportIds.filter(cleanToken))] : [];
  if (!validOrigin(origin) || !normalizedPersonId || !validReports.length) return;
  if (!await lockStaffHoldOwner(tx, origin.app, memberId, normalizedPersonId)) return;
  await tx`insert into platform.report_safety_carryovers (app_id,origin_runtime_id,report_id,person_id)
    select ${origin.app},${origin.runtime},report_id,${normalizedPersonId}::uuid from unnest(${tx.array(validReports, "TEXT")}::text[]) as report_id
    on conflict (app_id,origin_runtime_id,report_id) do nothing`;
}

export async function archivedReportSubject(tx: SQL, origin: ReportOrigin, reportId: string): Promise<string | undefined> {
  if (!validOrigin(origin) || !cleanToken(reportId)) return undefined;
  const [row] = await tx<{ person_id: string }[]>`select person_id::text from platform.report_safety_carryovers
    where app_id=${origin.app} and origin_runtime_id=${origin.runtime} and report_id=${reportId}`;
  return row?.person_id;
}

async function lockArchivedReportSubject(tx: SQL, origin: ReportOrigin, reportId: string, personId: string): Promise<boolean> {
  const normalizedPersonId = normalizeUuid(personId);
  if (!validOrigin(origin) || !cleanToken(reportId) || !normalizedPersonId) return false;
  const [person] = await tx`select id from platform.people where id=${normalizedPersonId}::uuid and deleted_at is null for update`;
  return !!person && await archivedReportSubject(tx, origin, reportId) === normalizedPersonId;
}

async function removeReportRestriction(tx: SQL, origin: ReportOrigin, reportId: string, personId: string): Promise<void> {
  const normalizedPersonId = normalizeUuid(personId);
  if (!validOrigin(origin) || !cleanToken(reportId) || !normalizedPersonId) return;
  await tx`delete from platform.report_safety_carryovers where app_id=${origin.app} and origin_runtime_id=${origin.runtime}
    and report_id=${reportId} and person_id=${normalizedPersonId}::uuid`;
}

/** Called after the originating runtime locks and dismisses the exact report. */
export async function dismissReportRestriction(tx: SQL, origin: ReportOrigin, reportId: string): Promise<void> {
  if (!validOrigin(origin) || !cleanToken(reportId)) return;
  const personId = await archivedReportSubject(tx, origin, reportId);
  if (personId && await lockArchivedReportSubject(tx, origin, reportId, personId)) {
    await removeReportRestriction(tx, origin, reportId, personId);
  }
}

/** Move authority to an authenticated staff decision without leaving a claim window. */
export async function holdFromArchivedReport(tx: SQL, origin: ReportOrigin, reportId: string, personId: string,
  scope: string, decisionId: string, at: number): Promise<void> {
  const normalizedPersonId = normalizeUuid(personId);
  const normalizedDecisionId = normalizeUuid(decisionId);
  if (!validOrigin(origin) || !cleanToken(reportId) || !normalizedPersonId || !normalizedDecisionId
    || (scope !== "*" && scope !== origin.app) || !validTimestamp(at)
    || !await lockArchivedReportSubject(tx, origin, reportId, normalizedPersonId)) throw new StaffHoldStateChanged();
  await writeStaffHold(tx, normalizedPersonId, scope, normalizedDecisionId, at);
  await removeReportRestriction(tx, origin, reportId, normalizedPersonId);
}
