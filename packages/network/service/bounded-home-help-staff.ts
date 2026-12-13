import type { SQL } from "../../core/src/runtime/postgres.ts";
import { allowed, rolesFor } from "../../../apps/observatory/src/staff.ts";
import { STAFF_ROLES, type RoleGrant, type StaffRole, type StaffUser } from "../../../apps/observatory/src/types.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import { readCapped } from "../../platform/src/body.ts";
import type { BoundedHomeHelp } from "../src/bounded-help.ts";
import type { HomeHelpConsentKey } from "../src/bounded-home-help-consent.ts";

const QUEUE_PATH = "/safety/home-help";
const BODY_LIMIT = 4096;
const PLAN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_REVISION = 2_147_483_647;

type Decision = { action: "nominate" | "approve"; revision: number; helperIds: string[] } | { action: "close"; revision: number };

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_REVISION;

const validStaffId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 320 && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);

const validCityQuery = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64 && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);

const isStaffRole = (value: unknown): value is StaffRole =>
  typeof value === "string" && (STAFF_ROLES as readonly string[]).includes(value);

function readPlainObject(value: unknown): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol" || key === "__proto__") return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

function readPlainStringArray(value: unknown, maxLen: number): string[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    const len = value.length;
    if (len < 1 || len > maxLen) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== len + 1) return null;
    const out: string[] = [];
    for (let i = 0; i < len; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string") return null;
      out.push(descriptor.value);
    }
    return out;
  } catch {
    return null;
  }
}

function snapshotStaffUser(rawUser: unknown): StaffUser | null {
  try {
    if (!rawUser || typeof rawUser !== "object" || Array.isArray(rawUser)) return null;
    const candidate = rawUser as StaffUser;
    const id = candidate.id;
    const rawRoles = candidate.roles;
    const rawGrants = candidate.grants;
    const via = candidate.via;
    if (!validStaffId(id) || (via !== "token" && via !== "sso") || !Array.isArray(rawRoles)) return null;
    const roles: StaffRole[] = [];
    for (let i = 0; i < rawRoles.length; i += 1) {
      const role = rawRoles[i];
      if (!isStaffRole(role)) return null;
      if (!roles.includes(role)) roles.push(role);
    }
    let grants: RoleGrant[];
    if (rawGrants === undefined) {
      grants = roles.map(role => ({ role, app: "*" }));
    } else {
      if (!Array.isArray(rawGrants)) return null;
      grants = [];
      for (let i = 0; i < rawGrants.length; i += 1) {
        const grant = rawGrants[i];
        if (!grant || typeof grant !== "object" || Array.isArray(grant)) return null;
        const role = grant.role;
        const grantApp = grant.app;
        if (!isStaffRole(role) || typeof grantApp !== "string" || (grantApp !== "*" && !isAppId(grantApp))) return null;
        grants.push({ role, app: grantApp });
      }
    }
    return { id, roles, grants, via };
  } catch {
    return null;
  }
}

function validStaffRequestUrl(rawUrl: string, app: AppId, path: string): boolean {
  if (rawUrl.includes("#")) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.hash !== "" || (rawUrl.includes("?") && parsed.search === "")) return false;
  if (parsed.pathname !== path && parsed.pathname !== `/apps/${app}${path}`) return false;
  const seen = new Set<string>();
  for (const [key, value] of parsed.searchParams) {
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === "app") {
      if (value !== app) return false;
    } else if (key === "city") {
      if (!validCityQuery(value)) return false;
    } else {
      return false;
    }
  }
  return true;
}

export type BoundedHomeHelpStaffAudit = {
  at: number;
  actor: string;
  roles: StaffRole[];
  app: AppId;
  mode: "real";
  ok: boolean;
} & ({ action: "read_bounded_home_help" } | {
  action: "decide_bounded_home_help";
  targetType: "case";
  targetId: string;
  detail: { decision: Decision["action"]; revision: number };
});

export interface BoundedHomeHelpStaffDeps {
  store: BoundedHomeHelp;
  transaction<T>(app: AppId, run: (tx: SQL) => Promise<T>): Promise<T>;
  /** Write through this transaction. A failed audit rolls back any decision. */
  writeAudit(tx: SQL, entry: BoundedHomeHelpStaffAudit): Promise<void>;
  stageConsent?(tx: SQL, key: HomeHelpConsentKey): Promise<boolean>;
  now(): number;
}

export interface BoundedHomeHelpStaffRoute {
  app: AppId;
  /** The staff router's canonical path after resolving its app scope. */
  path: string;
  /** The authenticated actor of record from the staff router. */
  user: StaffUser;
}

/** Append the staff audit through the same transaction as the read or decision. */
export async function writeBoundedHomeHelpStaffAudit(tx: SQL, entry: BoundedHomeHelpStaffAudit): Promise<void> {
  let at: number;
  let actor: string;
  let roles: StaffRole[];
  let app: AppId;
  let mode: "real";
  let ok: boolean;
  let action: BoundedHomeHelpStaffAudit["action"];
  let targetType: "case" | null = null;
  let targetId: string | null = null;
  let detail: Record<string, unknown> = {};
  try {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new TypeError("Invalid home-help staff audit entry");
    }
    const candidateAt = entry.at;
    const candidateActor = entry.actor;
    const candidateRoles = entry.roles;
    const candidateApp = entry.app;
    const candidateMode = entry.mode;
    const candidateOk = entry.ok;
    const candidateAction = entry.action;
    if (!validEpochMs(candidateAt)) throw new RangeError("Invalid home-help staff audit timestamp");
    if (!validStaffId(candidateActor) || !isAppId(candidateApp) || candidateMode !== "real" || typeof candidateOk !== "boolean" || !Array.isArray(candidateRoles)) {
      throw new TypeError("Invalid home-help staff audit entry");
    }
    const cleanRoles: StaffRole[] = [];
    for (let i = 0; i < candidateRoles.length; i += 1) {
      const role = candidateRoles[i];
      if (!isStaffRole(role)) throw new TypeError("Invalid home-help staff audit role");
      cleanRoles.push(role);
    }
    if (candidateAction === "read_bounded_home_help") {
      action = candidateAction;
    } else if (candidateAction === "decide_bounded_home_help") {
      const candidateTargetType = entry.targetType;
      const candidateTargetId = entry.targetId;
      const candidateDetail = entry.detail;
      if (!candidateDetail || typeof candidateDetail !== "object" || Array.isArray(candidateDetail)) {
        throw new TypeError("Invalid home-help staff audit detail");
      }
      const decision = candidateDetail.decision;
      const revision = candidateDetail.revision;
      if (candidateTargetType !== "case" || typeof candidateTargetId !== "string" || !PLAN_ID.test(candidateTargetId)
        || (decision !== "nominate" && decision !== "approve" && decision !== "close") || !validRevision(revision)) {
        throw new TypeError("Invalid home-help staff audit target");
      }
      action = candidateAction;
      targetType = candidateTargetType;
      targetId = candidateTargetId;
      detail = { decision, revision };
    } else {
      throw new TypeError("Invalid home-help staff audit action");
    }
    at = candidateAt;
    actor = candidateActor;
    roles = cleanRoles;
    app = candidateApp;
    mode = candidateMode;
    ok = candidateOk;
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new TypeError("Invalid home-help staff audit entry");
  }
  await tx`insert into network.staff_audit (at, actor, roles, action, target_type, target_id, mode, ok, detail, app_id)
    values (${new Date(at)}, ${actor}, ${tx.array(roles, "TEXT")}, ${action}, ${targetType},
      ${targetId}, ${mode}, ${ok}, ${detail}::jsonb, ${app})`;
}

function parseDecision(input: unknown): Decision | undefined {
  const record = readPlainObject(input);
  if (!record) return;
  const keys = Object.keys(record);
  if (!Object.hasOwn(record, "action") || !Object.hasOwn(record, "revision")) return;
  const action = record.action;
  const revision = record.revision;
  if (!validRevision(revision)) return;
  if (action === "close" && keys.length === 2) return { action: "close", revision };
  if ((action !== "nominate" && action !== "approve") || keys.length !== 3 || !Object.hasOwn(record, "helperIds")) return;
  const rawHelpers = readPlainStringArray(record.helperIds, 3);
  if (!rawHelpers) return;
  const helperIds: string[] = [];
  for (const id of rawHelpers) {
    if (!MEMBER_ID.test(id) || helperIds.includes(id)) return;
    helperIds.push(id);
  }
  return { action, revision, helperIds };
}

function json(status: number, value: unknown, allow?: string): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store", ...(allow ? { allow } : {}) } });
}

/** Pass the authenticated staff user. An unrelated path belongs to the surrounding router. */
export async function handleBoundedHomeHelpStaff(
  deps: BoundedHomeHelpStaffDeps, request: Request, route: BoundedHomeHelpStaffRoute,
): Promise<Response | undefined> {
  let path: unknown;
  let rawApp: unknown;
  let rawUser: unknown;
  try {
    if (!route || typeof route !== "object" || Array.isArray(route)) {
      return json(503, { ok: false, error: "home_help_unavailable" });
    }
    path = route.path;
    rawApp = route.app;
    rawUser = route.user;
  } catch {
    return json(503, { ok: false, error: "home_help_unavailable" });
  }
  if (typeof path !== "string" || (path !== QUEUE_PATH && !path.startsWith(`${QUEUE_PATH}/`))) return;

  let store: BoundedHomeHelp;
  let runTransaction: BoundedHomeHelpStaffDeps["transaction"];
  let writeAuditFn: BoundedHomeHelpStaffDeps["writeAudit"];
  let stageConsentFn: BoundedHomeHelpStaffDeps["stageConsent"];
  let readNow: () => number;
  let method: string;
  let rawUrl: string;
  try {
    if (!deps || typeof deps !== "object" || Array.isArray(deps) || !request || typeof request !== "object") {
      return json(503, { ok: false, error: "home_help_unavailable" });
    }
    const candidateStore = deps.store;
    const candidateTransaction = deps.transaction;
    const candidateWriteAudit = deps.writeAudit;
    const candidateStageConsent = deps.stageConsent;
    const candidateNow = deps.now;
    const candidateMethod = request.method;
    const candidateUrl = request.url;
    if (!candidateStore || typeof candidateStore !== "object" || typeof candidateTransaction !== "function"
      || typeof candidateWriteAudit !== "function" || (candidateStageConsent !== undefined && typeof candidateStageConsent !== "function")
      || typeof candidateNow !== "function" || typeof candidateMethod !== "string" || typeof candidateUrl !== "string") {
      return json(503, { ok: false, error: "home_help_unavailable" });
    }
    store = candidateStore;
    runTransaction = candidateTransaction.bind(deps);
    writeAuditFn = candidateWriteAudit.bind(deps);
    stageConsentFn = candidateStageConsent?.bind(deps);
    readNow = () => candidateNow.call(deps);
    method = candidateMethod;
    rawUrl = candidateUrl;
  } catch {
    return json(503, { ok: false, error: "home_help_unavailable" });
  }

  const user = snapshotStaffUser(rawUser);
  if (!isAppId(rawApp) || !user || !allowed(user, ["safety"], rawApp, "real")) {
    return json(403, { ok: false, error: "forbidden" });
  }
  const app = rawApp;
  const staffId = user.id;
  const audit = { actor: staffId, roles: [...rolesFor(user, app, "real")], app, mode: "real" as const };
  const reviewer = { app, staffId };

  if (path === QUEUE_PATH) {
    if (method !== "GET") return json(405, { ok: false, error: "method_not_allowed" }, "GET");
    if (!validStaffRequestUrl(rawUrl, app, path)) return json(400, { ok: false, error: "invalid_request" });
    try {
      const items = await runTransaction(app, async tx => {
        const plans = await store.listForReview(tx, reviewer);
        const at = readNow();
        if (!validEpochMs(at)) throw new RangeError("Invalid staff audit timestamp");
        await writeAuditFn(tx, { ...audit, at, action: "read_bounded_home_help", ok: true });
        return plans;
      });
      return json(200, { ok: true, items });
    } catch {
      return json(503, { ok: false, error: "home_help_unavailable" });
    }
  }

  if (method !== "POST") return json(405, { ok: false, error: "method_not_allowed" }, "POST");
  const id = path.slice(QUEUE_PATH.length + 1);
  if (!PLAN_ID.test(id)) return json(400, { ok: false, error: "invalid_plan_id" });
  if (!validStaffRequestUrl(rawUrl, app, path)) return json(400, { ok: false, error: "invalid_request" });
  let decision: Decision | undefined;
  try {
    const bytes = await readCapped(request, BODY_LIMIT);
    if (bytes === "too_large") return json(413, { ok: false, error: "payload_too_large" });
    decision = parseDecision(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return json(400, { ok: false, error: "invalid_decision" });
  }
  if (!decision) return json(400, { ok: false, error: "invalid_decision" });

  const { action, revision } = decision;
  try {
    const result = await runTransaction(app, async tx => {
      const key = { app, id, revision };
      const changed = decision.action === "close"
        ? await store.close(tx, { ...key, actor: { kind: "reviewer", staffId } })
        : decision.action === "nominate"
          ? await store.proposeRoster(tx, { ...key, helperIds: decision.helperIds })
          : await store.approve(tx, { ...key, staffId: reviewer.staffId, helperIds: decision.helperIds });
      if (changed && decision.action === "approve" && stageConsentFn && !await stageConsentFn(tx, key)) {
        throw new Error("The approved consent roster could not be staged");
      }
      const at = readNow();
      if (!validEpochMs(at)) throw new RangeError("Invalid staff audit timestamp");
      await writeAuditFn(tx, {
        ...audit, at, action: "decide_bounded_home_help", targetType: "case", targetId: id,
        ok: !!changed, detail: { decision: action, revision },
      });
      return changed;
    });
    if (!result) return json(409, { ok: false, error: "plan_unavailable" });
    return json(200, result === true ? { ok: true } : { ok: true, result });
  } catch {
    return json(503, { ok: false, error: "home_help_unavailable" });
  }
}
