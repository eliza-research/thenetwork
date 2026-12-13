import { randomUUID } from "node:crypto";
import {
  privacySupportAllowed, privacySupportDecision, privacySupportExportApps, privacySupportOperation, privacySupportScopeAllowed,
  type PrivacySupportDecision, type PrivacySupportOperation, type PrivacySupportScope,
} from "../../core/src/generated/accountPrivacy.ts";
import {
  replayItemDone, replayKeepsOperationFailure, replayKindOrder, replayOperationFailureOutcome, replayReadyAfterBatch,
  replayStartAllowed, type ReplayOutcome,
} from "../../core/src/generated/databaseRestore.ts";
import { APP_IDS, isAppId, type AppId } from "../../platform/src/apps.ts";
import { readCapped } from "../../platform/src/body.ts";
import { maskPhone, normalizePhone } from "../../platform/src/phone.ts";
import { globalRolesFor } from "../../../apps/observatory/src/staff.ts";
import type { AuditEntry, StaffUser } from "../../../apps/observatory/src/types.ts";
import type { NetworkService } from "./service.ts";

const REQUESTS = "/privacy/requests";
const REPLAY = "/privacy/replay";
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const MAX_PRIVACY_BODY_BYTES = 4_096;
const MAX_EPOCH_MS = 253_402_300_799_999;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const WHITESPACE = /\s/u;

type Body = Record<string, unknown>;
interface SupportRequestRow {
  id: string; operation: "export" | "erase"; app_id: AppId; scope: "app" | "all"; phone_hash: string;
  person_id: string | null; created_at: Date; completed_at: Date | null; outcome: "exported" | "erased" | null;
}
interface ReplayRow { id: string; kind: "erase" | "leave" | "stop" | "ban"; person_id: string; app_id: AppId | null; member_id: string | null; outcome: string | null }

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;
const validActorId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200 && !WHITESPACE.test(value) && !CONTROL_CHARS.test(value);
const ownField = (body: Body, key: string): unknown => (Object.hasOwn(body, key) ? body[key] : undefined);

function readClockNow(svc: NetworkService): number {
  const now = svc.clock.now();
  if (!validEpochMs(now)) throw new RangeError("invalid clock timestamp");
  return now;
}

const confirmLocks = new WeakMap<NetworkService, Map<string, Promise<void>>>();

async function withConfirmLock<T>(svc: NetworkService, id: string, run: () => Promise<T>): Promise<T> {
  let locks = confirmLocks.get(svc);
  if (!locks) {
    locks = new Map();
    confirmLocks.set(svc, locks);
  }
  const previous = locks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => gate);
  locks.set(id, queued);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (locks.get(id) === queued) locks.delete(id);
  }
}

async function readBody(req: Request): Promise<Body | "too_large" | undefined> {
  if (req.method !== "POST") return undefined;
  try {
    const raw = await readCapped(req, MAX_PRIVACY_BODY_BYTES);
    if (raw === "too_large") return "too_large";
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.getPrototypeOf(parsed) === Object.prototype
      ? parsed as Body
      : undefined;
  } catch {
    return undefined;
  }
}

const OPERATIONS: Record<string, PrivacySupportOperation> = { export: "SupportExport", erase: "SupportErase" };
const SCOPES: Record<string, PrivacySupportScope> = { app: "SupportOneApp", all: "SupportEveryApp" };
const operationName = (o: PrivacySupportOperation) => (o === "SupportErase" ? "erase" : "export");
const scopeName = (s: PrivacySupportScope) => (s === "SupportEveryApp" ? "all" : "app");

const REFUSALS: Record<Exclude<PrivacySupportDecision, "SupportProceeds" | "SupportAlreadyDone">, [string, number]> = {
  SupportUnavailable: ["request_unavailable", 404],
  SupportTargetChanged: ["target_changed", 409],
  SupportCodeRefused: ["code_refused", 403],
};

export async function handlePrivacyStaff(svc: NetworkService, req: Request, path: string, user: StaffUser): Promise<Response | undefined> {
  const confirm = path.match(/^\/privacy\/requests\/([^/]+)\/confirm$/);
  if (path !== REQUESTS && path !== REPLAY && !confirm) return undefined;
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const roles = globalRolesFor(user);
  if (!validActorId(user.id) || !roles.includes("admin")) {
    return json({ ok: false, code: "forbidden", error: "needs role admin@*" }, 403);
  }
  const body = await readBody(req);
  if (body === "too_large") return json({ ok: false, error: "body_too_large" }, 413);
  if (!body) return json({ ok: false, error: "invalid_body" }, 400);
  const rawReason = ownField(body, "reason");
  const reason = typeof rawReason === "string" && !CONTROL_CHARS.test(rawReason) ? rawReason.trim() : "";
  if (!privacySupportAllowed(roles, reason.length)) {
    return json({ ok: false, error: "reason_required" }, 400);
  }
  if (path === REPLAY) return replay(svc, user, reason);
  const e164 = normalizePhone(ownField(body, "phone"));
  if (!e164) return json({ ok: false, error: "phone_required" }, 400);
  if (confirm) return confirmRequest(svc, user, reason, confirm[1]!, e164, body);
  return startRequest(svc, user, reason, e164, body);
}

async function audited(svc: NetworkService, user: StaffUser, entry: Pick<AuditEntry, "action" | "targetId" | "reason" | "detail">, run: () => Promise<{ ok: boolean; detail?: Record<string, unknown>; response: Response }>): Promise<Response> {
  const base = { actor: user.id, roles: [...user.roles], mode: "real" as const, targetType: "person" as const, ...entry };
  await svc.audit.write({ ...base, at: readClockNow(svc), ok: true, detail: { ...entry.detail, phase: "requested" } });
  let result: Awaited<ReturnType<typeof run>>;
  try { result = await run(); } catch (error) {
    await svc.audit.write({ ...base, at: readClockNow(svc), ok: false, detail: { ...entry.detail, phase: "result", failed: true } });
    throw error;
  }
  await svc.audit.write({ ...base, at: readClockNow(svc), ok: result.ok, detail: { ...entry.detail, ...result.detail, phase: "result" } });
  return result.response;
}

async function startRequest(svc: NetworkService, user: StaffUser, reason: string, e164: string, body: Body): Promise<Response> {
  const rawOperation = ownField(body, "operation");
  const operation = typeof rawOperation === "string" && Object.hasOwn(OPERATIONS, rawOperation) ? OPERATIONS[rawOperation] : undefined;
  const rawScope = ownField(body, "scope");
  const scope = rawScope === undefined
    ? (operation === "SupportErase" ? "SupportEveryApp" : undefined)
    : (typeof rawScope === "string" && Object.hasOwn(SCOPES, rawScope) ? SCOPES[rawScope] : undefined);
  const rawApp = ownField(body, "app");
  if (!operation || !scope || !isAppId(rawApp)) return json({ ok: false, error: "operation_scope_and_app_required" }, 400);
  if (!privacySupportScopeAllowed(operation, scope)) return json({ ok: false, error: "erase_covers_every_app" }, 400);
  const app = rawApp;
  const phoneHash = svc.accounts.phoneHash(e164);
  return audited(svc, user, { action: "privacy_request", targetId: phoneHash.slice(0, 16), reason, detail: { operation: operationName(operation), scope: scopeName(scope), app } }, async () => {
    if (await svc.accounts.held(e164)) return { ok: false, detail: { refused: "held" }, response: json({ ok: false, error: "phone_held" }, 409) };
    const person = await svc.accounts.personFor(e164);
    const id = randomUUID();
    const createdAt = readClockNow(svc);
    await svc.sql`insert into platform.privacy_requests (id, operation, app_id, scope, phone_hash, person_id, requested_by, created_at)
      values (${id}::uuid, ${operationName(operation)}, ${app}, ${scopeName(scope)}, ${phoneHash}, ${person?.id ?? null}::uuid, ${user.id}, ${new Date(createdAt)})`;
    // Support identity confirmation: a banned holder still gets the code (spec/accountPrivacy.md).
    const sent = await svc.publicApi.otp.start(svc.apps[app], e164, `staff:${user.id}`, false);
    if (!sent.ok) return { ok: false, detail: { request: id, refused: "rate_limited" }, response: json({ ok: false, error: "rate_limited", retryAfterMs: sent.retryAfterMs }, 429) };
    const memberships = person ? (await svc.people.memberships(person.id)).filter(m => m.state !== "removed").map(m => ({ app: m.app, state: m.state })) : [];
    return { ok: true, detail: { request: id }, response: json({ ok: true, requestId: id, personId: person?.id ?? null, phone: maskPhone(e164), memberships, codeSent: true }) };
  });
}

async function confirmRequest(svc: NetworkService, user: StaffUser, reason: string, id: string, e164: string, body: Body): Promise<Response> {
  if (!UUID.test(id)) return json({ ok: false, error: "request_unavailable" }, 404);
  if (!Object.hasOwn(body, "personId")) return json({ ok: false, error: "person_id_required" }, 400);
  const rawPersonId = body.personId;
  const echoed = rawPersonId === null || (typeof rawPersonId === "string" && UUID.test(rawPersonId)) ? rawPersonId : undefined;
  if (echoed === undefined) return json({ ok: false, error: "person_id_required" }, 400);
  const rawCode = ownField(body, "code");
  const code = typeof rawCode === "string" && !CONTROL_CHARS.test(rawCode) ? rawCode.trim() : "";
  if (!code || code.length > 32) return json({ ok: false, error: "code_required" }, 400);
  return audited(svc, user, { action: "privacy_confirm", targetId: id, reason, detail: {} }, () => withConfirmLock(svc, id, async () => {
    const [row] = await svc.sql<SupportRequestRow[]>`select id, operation, app_id, scope, phone_hash, person_id, created_at, completed_at, outcome
      from platform.privacy_requests where id = ${id}::uuid`;
    const now = readClockNow(svc);
    const owner = (await svc.accounts.held(e164)) ? undefined : (await svc.accounts.personFor(e164))?.id ?? null;
    const createdAtMs = row ? new Date(row.created_at).getTime() : NaN;
    const storedOperation = row && Object.hasOwn(OPERATIONS, row.operation) ? OPERATIONS[row.operation] : undefined;
    const storedScope = row && Object.hasOwn(SCOPES, row.scope) ? SCOPES[row.scope] : undefined;
    const validRow = !!row && !!storedOperation && !!storedScope && isAppId(row.app_id) && validEpochMs(createdAtMs);
    const facts = [
      validRow && row.phone_hash === svc.accounts.phoneHash(e164), !!row?.completed_at, validRow ? now - createdAtMs : -1,
      validRow && echoed === row.person_id, validRow && owner === row.person_id,
    ] as const;
    let decision = privacySupportDecision(...facts, true);
    if (decision === "SupportProceeds") decision = privacySupportDecision(...facts, await svc.publicApi.otp.verify(row!.app_id, e164, code, `staff:${user.id}`));
    if (decision === "SupportAlreadyDone") return { ok: true, detail: { already: row!.outcome }, response: json({ ok: true, outcome: row!.outcome, already: true }) };
    if (decision !== "SupportProceeds") {
      const [error, status] = REFUSALS[decision];
      return { ok: false, detail: { refused: error }, response: json({ ok: false, error }, status) };
    }
    const who = { e164, personId: row!.person_id };
    const complete = async (outcome: "exported" | "erased") => {
      const completedAt = readClockNow(svc);
      const [updated] = await svc.sql<{ outcome: "exported" | "erased" }[]>`update platform.privacy_requests
        set completed_at = ${new Date(completedAt)}, completed_by = ${user.id}, outcome = ${outcome}
        where id = ${id}::uuid and completed_at is null returning outcome`;
      if (updated) return { already: false as const, outcome: updated.outcome };
      const [existing] = await svc.sql<{ outcome: "exported" | "erased" | null }[]>`select outcome
        from platform.privacy_requests where id = ${id}::uuid`;
      return { already: true as const, outcome: existing?.outcome ?? outcome };
    };
    if (privacySupportOperation(storedOperation!) === "DeleteAccount") {
      if (!(await svc.accounts.deleteAll(who))) return { ok: false, detail: { refused: "erasure_refused" }, response: json({ ok: false, error: "erasure_refused" }, 409) };
      const done = await complete("erased");
      if (done.already) return { ok: true, detail: { already: done.outcome }, response: json({ ok: true, outcome: done.outcome, already: true }) };
      return { ok: true, detail: { outcome: "erased" }, response: json({ ok: true, outcome: "erased", personId: row!.person_id, phone: maskPhone(e164) }) };
    }
    const apps = privacySupportExportApps(storedScope!, row!.app_id, [...APP_IDS]).filter(isAppId);
    const exports: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const app of apps) exports[app] = await svc.accounts.exportApp(svc.apps[app], who);
    const done = await complete("exported");
    if (done.already) return { ok: true, detail: { already: done.outcome }, response: json({ ok: true, outcome: done.outcome, already: true }) };
    return { ok: true, detail: { outcome: "exported", apps }, response: json({ ok: true, outcome: "exported", personId: row!.person_id, phone: maskPhone(e164), exports }) };
  }));
}

async function replay(svc: NetworkService, user: StaffUser, reason: string): Promise<Response> {
  return audited(svc, user, { action: "privacy_replay", targetId: "restore", reason, detail: {} }, async () => {
    const { items, open } = await runPrivacyReplay(svc, user);
    return { ok: true, detail: { replayed: items.length, open }, response: json({ ok: true, items }) };
  });
}

const RESTORE_REPLAY_ACTOR: StaffUser = { id: "system:restore-replay", roles: ["admin", "safety"], grants: [{ role: "admin", app: "*" }, { role: "safety", app: "*" }], via: "token" };

export async function replayPrivacyAtStart(svc: NetworkService): Promise<void> {
  const [open] = await svc.sql<{ n: number; forget: boolean; connector: boolean }[]>`select count(*)::int as n,
    coalesce(bool_or(kind in ('erase', 'leave')), false) as forget, exists (select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'oauth' and c.relname = 'grants') as connector
    from platform.privacy_replay where replayed_at is null`;
  if (!open?.n) return;
  if (!replayStartAllowed(open.forget, open.connector, svc.eraseHooksRegistered())) {
    throw new Error("refusing to start: the privacy replay has open erasures or leaves and the connector forget hooks are not registered; create the MCP server (createServiceMcp) before start");
  }
  const readiness = await audited(svc, RESTORE_REPLAY_ACTOR, { action: "privacy_replay", targetId: "restore", reason: "start after a restore", detail: {} }, async () => {
    const { items, open, ready } = await runPrivacyReplay(svc, RESTORE_REPLAY_ACTOR);
    const left = items.filter(i => !i.done);
    if (open) {
      const outcomes = left.length ? ` (${left.map(i => `${i.kind}:${i.outcome}`).join(", ")})` : "";
      svc.log(`[alert] privacy replay: ${open} item(s) stay open${outcomes}; see docs/runbook-privacy.md section 3`);
    }
    return { ok: open === 0, detail: { replayed: items.length, open, blocking: !ready }, response: new Response(null, { status: ready ? 204 : 503 }) };
  });
  if (!readiness.ok) throw new Error("refusing to start: privacy replay has unresolved operation failures or claims");
}

const CLAIM_MS = 10 * 60_000;
const OUTCOMES: Record<ReplayOutcome, string> = {
  ReplayApplied: "applied", ReplayAlreadyApplied: "already", ReplayTargetHeld: "held", ReplayTargetWithoutPhone: "no_phone", ReplayRefused: "refused",
  ReplayOperationFailed: replayOperationFailureOutcome,
};

async function runPrivacyReplay(svc: NetworkService, user: StaffUser) {
  const kindOrder = svc.sql.array(replayKindOrder, "text");
  const ids = await svc.sql<{ id: string }[]>`select id::text from platform.privacy_replay where replayed_at is null
    order by array_position(${kindOrder}, kind), id`;
  const items: { kind: ReplayRow["kind"]; outcome: string; done: boolean }[] = [];
  for (const { id } of ids) {
    const now = readClockNow(svc);
    if (!validEpochMs(now + CLAIM_MS)) throw new RangeError("invalid claim lease timestamp");
    const lease = new Date(now + CLAIM_MS);
    const [row] = await svc.sql<ReplayRow[]>`update platform.privacy_replay as item set claimed_until = ${lease}
      where item.id = ${id}::bigint and item.replayed_at is null
        and (item.claimed_until is null or item.claimed_until <= ${new Date(now)})
        and item.id = (select p.id from platform.privacy_replay p where p.person_id = item.person_id and p.replayed_at is null
          order by array_position(${kindOrder}, p.kind), p.id limit 1)
      returning item.id::text, item.kind, item.person_id::text, item.app_id, item.member_id, item.outcome`;
    if (!row) continue;
    const [result, note] = await replayOne(svc, user, row).catch((): [ReplayOutcome] => ["ReplayOperationFailed"]);
    const done = replayItemDone(result);
    const outcome = note ? `${OUTCOMES[result]}:${note}` : OUTCOMES[result];
    const durableOutcome = replayKeepsOperationFailure(row.outcome ?? "", result) ? replayOperationFailureOutcome : outcome;
    const [recorded] = await svc.sql`update platform.privacy_replay
      set outcome = ${durableOutcome},
      claimed_until = null,
      replayed_at = ${done ? new Date(readClockNow(svc)) : null}
      where id = ${row.id}::bigint and replayed_at is null and claimed_until = ${lease} returning id`;
    if (recorded) items.push({ kind: row.kind, outcome, done });
  }
  const [{ open, unexpected_open, unresolved_claim }] = await svc.sql<{ open: number; unexpected_open: boolean; unresolved_claim: boolean }[]>`
    select count(*)::int as open,
      coalesce(bool_or(outcome = ${replayOperationFailureOutcome}), false) as unexpected_open,
      coalesce(bool_or(claimed_until is not null), false) as unresolved_claim
    from platform.privacy_replay where replayed_at is null`;
  return { items, open, ready: replayReadyAfterBatch(unexpected_open, unresolved_claim) };
}

async function replayOne(svc: NetworkService, user: StaffUser, row: ReplayRow): Promise<[ReplayOutcome, string?]> {
  const [person] = await svc.sql<{ deleted: boolean }[]>`select deleted_at is not null as deleted from platform.people where id = ${row.person_id}::uuid`;
  if (!person || person.deleted) return ["ReplayAlreadyApplied"];
  if (row.kind === "leave" || row.kind === "stop") {
    if (!row.app_id || !isAppId(row.app_id) || !row.member_id) return ["ReplayOperationFailed"];
    const m = await svc.people.getMembership(row.person_id, row.app_id);
    const live = !!m && m.memberId === row.member_id && m.state !== "removed" && m.state !== "invited";
    if (!live) return ["ReplayAlreadyApplied"];
    if (row.kind === "stop") { await svc.replayStop(svc.apps[row.app_id], row.person_id); return ["ReplayApplied"]; }
  }
  const [phone] = await svc.sql<{ e164: string; hold: string | null }[]>`select e164, hold from platform.phone_identities
    where person_id = ${row.person_id}::uuid order by verified_at desc, e164 limit 1`;
  if (row.kind === "erase" || row.kind === "leave") {
    if (!phone) return ["ReplayTargetWithoutPhone"];
    if (phone.hold !== null) return ["ReplayTargetHeld"];
    const who = { e164: phone.e164, personId: row.person_id };
    if (row.kind === "erase") return [(await svc.accounts.deleteAll(who)) ? "ReplayApplied" : "ReplayRefused"];
    if (!row.app_id || !isAppId(row.app_id) || !row.member_id) return ["ReplayOperationFailed"];
    return [(await svc.accounts.leave(svc.apps[row.app_id], who, { expectedMemberId: row.member_id })) ? "ReplayApplied" : "ReplayRefused"];
  }
  const [ban] = await svc.sql<{ scope: "phone" | "person" }[]>`select scope from platform.bans
    where projection_completed_at is null and (person_id = ${row.person_id}::uuid
      or phone_hash in (select phone_hash from platform.people where id = ${row.person_id}::uuid)) order by at, id limit 1`;
  if (!ban) return ["ReplayAlreadyApplied"];
  const liveMemberships = (await svc.people.memberships(row.person_id)).filter(m => m.state !== "removed" && m.state !== "invited");
  if (!liveMemberships.length) return ["ReplayAlreadyApplied", "no_member"];
  let matched: { memberId: typeof liveMemberships[number]["memberId"]; rt: NonNullable<Awaited<ReturnType<NetworkService["runtimeOfMember"]>>> } | undefined;
  for (const candidate of liveMemberships) {
    const rt = await svc.runtimeOfMember(candidate.app, candidate.memberId);
    if (rt) {
      matched = { memberId: candidate.memberId, rt };
      break;
    }
  }
  if (!matched) return ["ReplayRefused", "no_runtime"];
  const resumed = await svc.ban(user, matched.rt, matched.memberId, ban.scope, "privacy replay after a restore");
  return resumed.ok ? ["ReplayApplied"] : ["ReplayRefused", resumed.reason];
}
