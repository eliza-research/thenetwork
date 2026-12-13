import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cloudflareAiToken, type Clock, type MemberId } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  RELAY_PATH,
  parseNetworkRouteAuthorityV1,
  type RelaySendResponse,
} from "../../core/src/svc/contract.ts";
import { svcVerify } from "../../core/src/svc/svc-auth.ts";
import type { ClefResult } from "../../engine/src/packs/slop/clef.ts";
import {
  RELAY_LIMITS,
  classifyRelayText,
  parseRelayRequest,
  relayGuard,
  type RelayClassifierHook,
  type RelayClassifierInput,
  type RelayClassifierOutput,
} from "../../engine/src/relay.ts";
import {
   DEFAULT_RELAY_CLEF_WEIGHTS,
  clefRelayClassifierFromEnv,
  validateRelayClefWeights,
  type ClefRelayOptions,
  type RelayClefWeights,
} from "../../engine/src/relayClef.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import { readCapped } from "../../platform/src/body.ts";
import { isPanicHaltedState, withdrawsSwap, type RelayOutcome } from "../src/relay.ts";
import type { CostLedger } from "./cost.ts";
import { PHOTO_RELAY_TEXT, type PhotoRelayAnswer, type PhotoRelayFinish } from "./photoRelayFlow.ts";
import { routeEnvelopeAllowed, sameNetworkAuthority, type NetworkRoutePolicy } from "./route-authority.ts";
import type { NetworkRuntime } from "./runtime.ts";

class RouteAuthorityExpiredError extends Error {}
class ClockInvalidError extends Error {}

export { RELAY_PATH };
export const RELAY_MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT = 2000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_SVC_UNIX_S = 999_999_999_999;
const KEYS = ["channel", "messageId", "app", "memberId", "itemId", "text"];
const PHOTO_ANSWER_KEYS = "status,text";

const NOTICE = {
  unconfirmed: "I've passed that on, but delivery isn't confirmed yet.",
  sent: "Sent.",
  withdrawn: "Okay, I won't share your number.",
};

export interface RelayEndpointDeps {
  sql: SQL;
  clock: Clock;
  secret: string | undefined;
  routePolicy?: NetworkRoutePolicy;
  accounts: Accounts;
  photoRequest: (input: { app: AppId; personId: string; memberId: string; text: string; threadId: string | null; inboundId: string; photoAsked: boolean; finish: PhotoRelayFinish }) => Promise<PhotoRelayAnswer | undefined>;
  runtimeFor(app: AppId): NetworkRuntime | undefined;
  runtimeOfMember?(app: AppId, memberId: string): Promise<NetworkRuntime | undefined>;
  hookFor: (app: AppId) => RelayClassifierHook;
}

const RELAY_CLEF_LRU_MAX = 512;
export const RELAY_CLEF_CACHE_MAX = 2_000;
export const RELAY_CLEF_CACHE_TTL_MS = 60 * 60 * 1000;

export interface RelayClefCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

const validSvcEpochMs = (v: unknown): v is number =>
  validEpochMs(v) && Math.floor(v / 1000) <= MAX_SVC_UNIX_S;

const validId = (v: unknown, max: number): v is string =>
  typeof v === "string" && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return undefined;
  }
}

function readPlainDataRecord(value: unknown, expectedKeys: string): Record<string, unknown> | undefined {
  const out = readPlainObject(value);
  if (!out) return undefined;
  return Object.keys(out).sort().join() === expectedKeys ? out : undefined;
}

function parseValidatedRoutePolicy(rawPolicy: unknown): NetworkRoutePolicy | undefined {
  const record = readPlainDataRecord(rawPolicy, "admitUntil,authority,drainUntil");
  if (!record) return undefined;
  const authRecord = readPlainDataRecord(record.authority, "audience,generation,realmId,routeId,version");
  if (!authRecord) return undefined;
  const authority = parseNetworkRouteAuthorityV1({
    version: authRecord.version,
    routeId: authRecord.routeId,
    generation: authRecord.generation,
    audience: authRecord.audience,
    realmId: authRecord.realmId,
  });
  const { admitUntil, drainUntil } = record;
  if (
    !authority ||
    !validEpochMs(admitUntil) ||
    !validEpochMs(drainUntil) ||
    admitUntil <= 0 ||
    drainUntil < admitUntil ||
    !sameNetworkAuthority(authority, authority)
  ) {
    return undefined;
  }
  return Object.freeze({ authority, admitUntil, drainUntil });
}

interface ValidatedCacheOptions {
  maxEntries: number;
  ttlMs: number;
  now: () => number;
  fetch: ClefRelayOptions["fetch"];
  clock: ClefRelayOptions["clock"];
}

function parseRelayCacheAndClassifierOptions(
  opts: unknown,
  defaultMaxEntries: number,
  allowHookOptions: boolean,
): ValidatedCacheOptions {
  const record = readPlainObject(opts);
  if (!record) throw new TypeError("Invalid relay Clef cache options");
  const allowedKeys = allowHookOptions
    ? new Set(["maxEntries", "ttlMs", "now", "fetch", "clock"])
    : new Set(["maxEntries", "ttlMs", "now"]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new TypeError("Invalid relay Clef cache options");
  }
  let maxEntries = defaultMaxEntries;
  if (record.maxEntries !== undefined) {
    if (
      typeof record.maxEntries !== "number" ||
      !Number.isSafeInteger(record.maxEntries) ||
      record.maxEntries < 0
    ) {
      throw new RangeError("Invalid relay Clef cache maxEntries");
    }
    maxEntries = record.maxEntries;
  }
  let ttlMs = RELAY_CLEF_CACHE_TTL_MS;
  if (record.ttlMs !== undefined) {
    if (typeof record.ttlMs !== "number" || !Number.isFinite(record.ttlMs) || record.ttlMs < 0) {
      throw new RangeError("Invalid relay Clef cache ttlMs");
    }
    ttlMs = record.ttlMs;
  }
  let now: () => number = () => performance.now();
  if (record.now !== undefined) {
    if (typeof record.now !== "function") {
      throw new TypeError("Invalid relay Clef cache clock");
    }
    now = record.now as () => number;
  }
  let fetchImpl: ClefRelayOptions["fetch"];
  if (record.fetch !== undefined) {
    if (typeof record.fetch !== "function") {
      throw new TypeError("Invalid relay Clef fetch option");
    }
    fetchImpl = record.fetch as ClefRelayOptions["fetch"];
  }
  let clockImpl: ClefRelayOptions["clock"];
  if (record.clock !== undefined) {
    if (typeof record.clock !== "function") {
      throw new TypeError("Invalid relay Clef clock option");
    }
    clockImpl = record.clock as ClefRelayOptions["clock"];
  }
  return { maxEntries, ttlMs, now, fetch: fetchImpl, clock: clockImpl };
}

function readEnvSnapshot(env: unknown): Record<string, string | undefined> {
  try {
    if (!env || typeof env !== "object" || Array.isArray(env)) {
      throw new TypeError("Invalid relay classifier environment");
    }
    const source = env as Record<string, unknown>;
    const keys = Object.keys(source);
    const out: Record<string, string | undefined> = {};
    for (const key of keys) {
      const val = source[key];
      if (val !== undefined && typeof val !== "string") {
        throw new TypeError("Invalid relay classifier environment");
      }
      out[key] = val;
    }
    return out;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid relay classifier environment");
  }
}

class BoundedTtlLru<V> {
  private readonly map = new Map<string, { value: V; expiresAt: number }>();
  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}
  private readNow(): number | undefined {
    try {
      const tick = this.now();
      return typeof tick === "number" && Number.isFinite(tick) ? tick : undefined;
    } catch {
      return undefined;
    }
  }
  get size(): number {
    return this.map.size;
  }
  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    const tick = this.readNow();
    if (tick === undefined || !Number.isFinite(hit.expiresAt) || tick >= hit.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }
  set(key: string, value: V): void {
    this.map.delete(key);
    if (this.maxEntries <= 0 || this.ttlMs <= 0) return;
    const tick = this.readNow();
    if (tick === undefined) return;
    const expiresAt = tick + this.ttlMs;
    if (!Number.isFinite(expiresAt)) return;
    this.map.set(key, { value, expiresAt });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

export function createRelayClefCache(opts: RelayClefCacheOptions = {}) {
  const checked = parseRelayCacheAndClassifierOptions(opts, RELAY_CLEF_CACHE_MAX, false);
  const lru = new BoundedTtlLru<ClefResult>(checked.maxEntries, checked.ttlMs, checked.now);
  return {
    get size(): number {
      return lru.size;
    },
    answers(key: string): ClefResult | undefined {
      return lru.get(key);
    },
    record(key: string, result: ClefResult): void {
      lru.set(key, result);
    },
  };
}

function normalizeRoutineRelayText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 80) return undefined;
  if (/[@$]|https?:\/\/|www\.|\d{4,}/i.test(trimmed)) return undefined;
  const norm = trimmed.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[.!?,]+$/g, "").trim();
  return norm || undefined;
}

export function relayClassifierFromEnv(
  env: Record<string, string | undefined>,
  log: (s: string) => void,
  cost?: CostLedger,
  opts: RelayClefCacheOptions & Pick<ClefRelayOptions, "fetch" | "clock"> = {},
): (app: AppId) => RelayClassifierHook {
  if (typeof log !== "function") throw new TypeError("Invalid relay classifier logger");
  const safeEnv = readEnvSnapshot(env);
  const checkedOpts = parseRelayCacheAndClassifierOptions(opts, RELAY_CLEF_LRU_MAX, true);
  if (!cloudflareAiToken(safeEnv) || !safeEnv.CLOUDFLARE_ACCOUNT_ID?.trim()) {
    log("relay classifier: Workers AI not configured; every relayed text is blocked");
    const closed: RelayClassifierHook = async () => {
      throw new Error("relay classifier not configured");
    };
    return () => closed;
  }
  const weights = safeEnv.RELAY_CLEF_WEIGHTS_PATH
    ? validateRelayClefWeights(
        JSON.parse(readFileSync(safeEnv.RELAY_CLEF_WEIGHTS_PATH, "utf8")) as RelayClefWeights,
      )
    : undefined;
  log(
    `relay classifier: rules + Clef (${safeEnv.RELAY_CLEF_MODEL === "clef" ? "clef" : "clef-flash"}, weights ${(weights ?? DEFAULT_RELAY_CLEF_WEIGHTS).version})`,
  );
  const cache = createRelayClefCache({
    maxEntries: checkedOpts.maxEntries,
    ttlMs: checkedOpts.ttlMs,
    now: checkedOpts.now,
  });
  const routineCache = new BoundedTtlLru<RelayClassifierOutput>(
    Math.min(checkedOpts.maxEntries, RELAY_CLEF_LRU_MAX),
    checkedOpts.ttlMs,
    checkedOpts.now,
  );
  const hooks = new Map<AppId, RelayClassifierHook>();
  return (app) => {
    let h = hooks.get(app);
    if (!h) {
      const meter = cost?.relayClefEvent(app);
      const rawHook = clefRelayClassifierFromEnv(safeEnv, {
        ...(weights ? { weights } : {}),
        ...(checkedOpts.fetch ? { fetch: checkedOpts.fetch } : {}),
        ...(checkedOpts.clock ? { clock: checkedOpts.clock } : {}),
        answers: (key) => cache.answers(key),
        record: (key, result) => cache.record(key, result),
        onEvent: (e) => {
          meter?.(e);
          if (e.outcome === "error" || e.outcome === "timeout") {
            log(`[relay] clef ${e.outcome}${e.status ? ` ${e.status}` : ""} (${e.ms} ms)`);
          }
        },
      });
      h = async (input: RelayClassifierInput): Promise<RelayClassifierOutput> => {
        const norm = input.kind === "text" ? normalizeRoutineRelayText(input.text) : undefined;
        const routineKey = norm
          ? createHash("sha256")
              .update(JSON.stringify([app, norm, (input.context ?? []).slice(-4), !!input.met]))
              .digest("hex")
          : undefined;
        if (routineKey) {
          const hit = routineCache.get(routineKey);
          if (hit) return hit;
        }
        const out = await rawHook(input);
        if (routineKey && !out.unavailable && out.flags.length === 0 && !(out.block?.length)) {
          routineCache.set(routineKey, out);
        }
        return out;
      };
      hooks.set(app, h);
    }
    return h;
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

interface StoredRelay {
  decision: RelaySendResponse["decision"];
  notice: string;
  outboundId?: string;
}

const isRelayDecision = (v: unknown): v is RelaySendResponse["decision"] =>
  v === "pass" || v === "hold" || v === "block" || v === "none";

function parseStoredRelay(value: unknown): StoredRelay | undefined {
  const record = readPlainObject(value);
  if (!record) return undefined;
  const keys = Object.keys(record);
  const allowed = new Set(["decision", "notice", "outboundId"]);
  for (const key of keys) {
    if (!allowed.has(key)) return undefined;
  }
  if (!isRelayDecision(record.decision) || typeof record.notice !== "string") return undefined;
  if (record.outboundId !== undefined && !validId(record.outboundId, 512)) return undefined;
  return record.outboundId !== undefined
    ? { decision: record.decision, notice: record.notice, outboundId: record.outboundId }
    : { decision: record.decision, notice: record.notice };
}

function parsePhotoRelayAnswer(value: unknown): PhotoRelayAnswer | undefined {
  const record = readPlainDataRecord(value, PHOTO_ANSWER_KEYS);
  if (!record) return undefined;
  const { status, text } = record;
  if (
    (status !== "texted" &&
      status !== "done" &&
      status !== "refused" &&
      status !== "unavailable" &&
      status !== "blocked") ||
    typeof text !== "string"
  ) {
    return undefined;
  }
  return { status, text };
}

function stored(outcome: RelayOutcome): StoredRelay {
  if (outcome.decision === "unnamed") return { decision: "none", notice: outcome.reason };
  if (outcome.decision === "sent") {
    return { decision: "pass", notice: outcome.reason, outboundId: `relay:${outcome.itemId}` };
  }
  return { decision: outcome.decision === "waiting" ? "hold" : "block", notice: outcome.reason };
}

async function answer(sql: SQL, app: AppId, s: StoredRelay, replayed: boolean): Promise<RelaySendResponse> {
  if (s.decision !== "pass" || !s.outboundId) {
    return { decision: s.decision, senderNotice: s.notice, delivered: false, replayed };
  }
  const [row] = await sql.begin(async (tx) => {
    await tx`select set_config('app.app_id',${app},true)`;
    return tx`select status,provider_message_ids,history_recorded from platform.outbound where app_id=${app} and id=${s.outboundId!}`;
  });
  let providerCount = 0;
  try {
    if (row && Array.isArray(row.provider_message_ids)) {
      providerCount = row.provider_message_ids.length;
    }
  } catch {
    providerCount = 0;
  }
  const delivered =
    !!row &&
    ["accepted", "sent", "delivered", "read"].includes(row.status) &&
    row.history_recorded === true &&
    providerCount > 0;
  return {
    decision: "pass",
    senderNotice: delivered
      ? NOTICE.sent
      : s.notice && s.notice !== NOTICE.sent
        ? s.notice
        : NOTICE.unconfirmed,
    delivered,
    replayed,
  };
}

export async function relayEndpoint(d: RelayEndpointDeps, req: Request): Promise<Response> {
  let sql: SQL;
  let clockObj: Clock;
  let clockNowFn: () => number;
  let secret: string | undefined;
  let routePolicy: NetworkRoutePolicy | undefined;
  let accountsObj: Accounts;
  let byPhoneHashFn: Accounts["byPhoneHash"];
  let activeMembershipFn: Accounts["activeMembership"];
  let photoRequestFn: RelayEndpointDeps["photoRequest"];
  let runtimeForFn: RelayEndpointDeps["runtimeFor"];
  let runtimeOfMemberFn: RelayEndpointDeps["runtimeOfMember"];
  let hookForFn: RelayEndpointDeps["hookFor"];
  try {
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      return json({ error: "unavailable" }, 503);
    }
    const rawSql = d.sql;
    const rawSqlBegin = rawSql ? rawSql.begin : undefined;
    const rawClock = d.clock;
    const rawClockNow =
      rawClock && typeof rawClock === "object" ? rawClock.now : undefined;
    const rawSecret = d.secret;
    const rawRoutePolicy = d.routePolicy;
    const rawAccounts = d.accounts;
    const rawByPhoneHash =
      rawAccounts && typeof rawAccounts === "object" ? rawAccounts.byPhoneHash : undefined;
    const rawActiveMembership =
      rawAccounts && typeof rawAccounts === "object" ? rawAccounts.activeMembership : undefined;
    const rawPhotoRequest = d.photoRequest;
    const rawRuntimeFor = d.runtimeFor;
    const rawRuntimeOfMember = d.runtimeOfMember;
    const rawHookFor = d.hookFor;
    if (
      typeof rawSql !== "function" ||
      typeof rawSqlBegin !== "function" ||
      !rawClock ||
      typeof rawClock !== "object" ||
      typeof rawClockNow !== "function" ||
      (rawSecret !== undefined && typeof rawSecret !== "string") ||
      !rawAccounts ||
      typeof rawAccounts !== "object" ||
      typeof rawByPhoneHash !== "function" ||
      typeof rawActiveMembership !== "function" ||
      typeof rawPhotoRequest !== "function" ||
      typeof rawRuntimeFor !== "function" ||
      (rawRuntimeOfMember !== undefined && typeof rawRuntimeOfMember !== "function") ||
      typeof rawHookFor !== "function"
    ) {
      return json({ error: "unavailable" }, 503);
    }
    if (rawRoutePolicy !== undefined) {
      routePolicy = parseValidatedRoutePolicy(rawRoutePolicy);
      if (!routePolicy) return json({ error: "unavailable" }, 503);
    }
    sql = rawSql;
    clockObj = rawClock;
    clockNowFn = rawClockNow;
    secret = rawSecret;
    accountsObj = rawAccounts;
    byPhoneHashFn = rawByPhoneHash;
    activeMembershipFn = rawActiveMembership;
    photoRequestFn = rawPhotoRequest;
    runtimeForFn = rawRuntimeFor;
    runtimeOfMemberFn = rawRuntimeOfMember;
    hookForFn = rawHookFor;
  } catch {
    return json({ error: "unavailable" }, 503);
  }

  let rawUrl: string;
  let method: string;
  let headers: { get(name: string): string | null };
  let url: URL;
  try {
    if (!req || typeof req !== "object") {
      return json({ error: "invalid_request" }, 400);
    }
    const candidateUrl = req.url;
    const candidateMethod = req.method;
    const candidateHeaders = req.headers;
    const candidateHeadersGet =
      candidateHeaders && typeof candidateHeaders === "object"
        ? candidateHeaders.get
        : undefined;
    if (
      typeof candidateUrl !== "string" ||
      typeof candidateMethod !== "string" ||
      !candidateHeaders ||
      typeof candidateHeaders !== "object" ||
      typeof candidateHeadersGet !== "function"
    ) {
      return json({ error: "invalid_request" }, 400);
    }
    rawUrl = candidateUrl;
    method = candidateMethod;
    headers = {
      get: (name: string) => candidateHeadersGet.call(candidateHeaders, name),
    };
    url = new URL(rawUrl);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  if (url.pathname !== RELAY_PATH) return json({ error: "not_found" }, 404);
  if (method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (url.search || url.hash || rawUrl.includes("?") || rawUrl.includes("#")) {
    return json({ error: "invalid_request" }, 400);
  }

  let bytes: Uint8Array | "too_large";
  try {
    bytes = await readCapped(req, RELAY_MAX_BODY_BYTES);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (bytes === "too_large") return json({ error: "payload_too_large" }, 413);

  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  let floorNow = 0;
  let clockFailed = false;
  const advanceNow = (): number | undefined => {
    if (clockFailed) return undefined;
    let tick: unknown;
    try {
      tick = clockNowFn.call(clockObj);
    } catch {
      clockFailed = true;
      return undefined;
    }
    if (!validSvcEpochMs(tick) || tick < floorNow) {
      clockFailed = true;
      return undefined;
    }
    floorNow = tick;
    return tick;
  };

  const authNow = advanceNow();
  if (authNow === undefined) return json({ error: "unavailable" }, 503);
  let auth: Awaited<ReturnType<typeof svcVerify>>;
  try {
    auth = await svcVerify(secret, {
      method,
      path: RELAY_PATH,
      headers,
      body: raw,
      nowS: Math.floor(authNow / 1000),
    });
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (!auth.ok) return json({ error: auth.reason }, auth.reason === "no_secret" ? 503 : 401);

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  const b = readPlainObject(parsedBody);
  if (!b) return json({ error: "invalid_request" }, 400);

  const routeNow = advanceNow();
  if (routeNow === undefined) return json({ error: "unavailable" }, 503);
  const hasNetworkAuthority = Object.hasOwn(b, "networkAuthority");
  const wireAuthority = hasNetworkAuthority ? b.networkAuthority : undefined;
  if (!routeEnvelopeAllowed(routePolicy, wireAuthority, routeNow)) {
    return json({ error: "route_authority_invalid" }, 403);
  }

  const expectedKeys = (hasNetworkAuthority ? [...KEYS, "networkAuthority"] : KEYS)
    .slice()
    .sort()
    .join();
  if (
    Object.keys(b).sort().join() !== expectedKeys ||
    (b.channel !== "blooio" && b.channel !== "twilio") ||
    !validId(b.messageId, 512) ||
    !isAppId(b.app) ||
    !validId(b.memberId, 256) ||
    (auth.id !== b.messageId && auth.id !== `${b.messageId}:relay`)
  ) {
    return json({ error: "invalid_request" }, 400);
  }
  if (
    (b.itemId !== null && !validId(b.itemId, 200)) ||
    typeof b.text !== "string" ||
    !b.text.trim() ||
    b.text.length > MAX_TEXT
  ) {
    return json({ error: "invalid_relay" }, 400);
  }

  const channel = b.channel;
  const messageId = b.messageId;
  const app = b.app;
  const memberId = b.memberId;
  const text = b.text.trim();
  const itemId = b.itemId;
  const turnId = `msg:${channel}:${messageId}`;

  let original: Record<string, any> | undefined;
  try {
    const rows = await sql`select status,sender_hash,response,network_authority from platform.inbound where id=${turnId}`;
    original = rows[0];
  } catch {
    return json({ error: "unavailable" }, 503);
  }

  const preTurnNow = advanceNow();
  if (preTurnNow === undefined) return json({ error: "unavailable" }, 503);
  if (!original) {
    return routePolicy
      ? json({ error: "route_admission_closed", retryable: false }, 403)
      : json({ error: "turn_scope_invalid", retryable: false }, 403);
  }
  if (!routeEnvelopeAllowed(routePolicy, original.network_authority ?? undefined, preTurnNow)) {
    return json({ error: "route_authority_invalid", retryable: false }, 403);
  }

  let originalSenderHash = "";
  let originalOutcomeOk = false;
  let activeItemsAllowed = itemId === null;
  try {
    originalSenderHash = typeof original.sender_hash === "string" ? original.sender_hash : "";
    const resp = original.response;
    originalOutcomeOk =
      original.status === "done" &&
      !!originalSenderHash &&
      !!resp &&
      typeof resp === "object" &&
      resp.outcome === "open" &&
      resp.app === app &&
      resp.memberId === memberId;
    if (originalOutcomeOk && !activeItemsAllowed) {
      const rawItems = resp.context?.activeItems ?? [];
      activeItemsAllowed =
        Array.isArray(rawItems) &&
        rawItems.some((item: unknown) => {
          if (!item || typeof item !== "object") return false;
          return (item as { id?: unknown }).id === itemId;
        });
    }
  } catch {
    originalOutcomeOk = false;
    activeItemsAllowed = false;
  }
  if (!originalOutcomeOk) return json({ error: "turn_scope_invalid", retryable: false }, 403);

  let personId = "";
  let personE164 = "";
  let rt: NetworkRuntime | undefined;
  let rtApp: NetworkRuntime["app"] | undefined;
  try {
    const who = await byPhoneHashFn.call(accountsObj, originalSenderHash);
    rt = runtimeOfMemberFn
      ? await runtimeOfMemberFn.call(d, app, memberId)
      : runtimeForFn.call(d, app);
    if (
      !who ||
      typeof who !== "object" ||
      !who.person ||
      typeof who.person !== "object" ||
      !validId(who.person.id, 256) ||
      !validId(who.e164, 64) ||
      !rt ||
      typeof rt !== "object" ||
      typeof rt.scoped !== "function" ||
      typeof rt.readState !== "function" ||
      typeof rt.unitOfWork !== "function" ||
      typeof rt.projectRecordedAges !== "function"
    ) {
      return json({ error: "membership_unavailable", retryable: false }, 403);
    }
    personId = who.person.id;
    personE164 = who.e164;
    rtApp = rt.app;
  } catch {
    return json({ error: "membership_unavailable", retryable: false }, 403);
  }
  const runtime = rt;

  const authorized = async (): Promise<boolean> => {
    try {
      const active = await activeMembershipFn.call(accountsObj, rtApp!, { e164: personE164, personId });
      return !!active && typeof active === "object" && active.membership?.memberId === memberId;
    } catch {
      return false;
    }
  };
  if (!(await authorized())) return json({ error: "membership_unavailable", retryable: false }, 403);

  let sourceBody: unknown;
  try {
    const [source] = await runtime.scoped(
      (tx) =>
        tx`select body from network.messages where app_id=${app} and id=${`in:${channel}:${messageId}`}
          and member_id=${memberId} and direction='inbound'`,
    );
    sourceBody = source?.body;
  } catch {
    return json({ error: "relay_source_invalid", retryable: false }, 403);
  }
  if (typeof sourceBody !== "string" || sourceBody.trim() !== text || !activeItemsAllowed) {
    return json({ error: "relay_source_invalid", retryable: false }, 403);
  }

  const receipt = createHash("sha256")
    .update(JSON.stringify([turnId, RELAY_PATH, `${messageId}:relay`]))
    .digest("hex");
  const digest = createHash("sha256").update(raw).digest("hex");
  const assertLockedRoute = (value: unknown) => {
    const tick = advanceNow();
    if (tick === undefined) throw new ClockInvalidError();
    if (!routeEnvelopeAllowed(routePolicy, value ?? undefined, tick)) {
      throw new RouteAuthorityExpiredError();
    }
  };
  const lock = async (tx: SQL) => {
    await tx`select id from platform.people where id=${personId} and deleted_at is null for update`;
    await tx`select set_config('app.app_id',${app},true)`;
    await tx`select member_id from platform.memberships where person_id=${personId} and app_id=${app} for update`;
    const [turn] = await tx`select status,response,sender_hash,action_receipts,network_authority from platform.inbound where id=${turnId} for update`;
    if (
      !turn ||
      turn.status !== "done" ||
      turn.sender_hash !== originalSenderHash ||
      turn.response?.outcome !== "open" ||
      turn.response.app !== app ||
      turn.response.memberId !== memberId ||
      !(await authorized())
    ) {
      throw new Error("Original turn authority changed");
    }
    assertLockedRoute(turn.network_authority);
    return turn;
  };
  const complete = async (tx: SQL, result: StoredRelay) => {
    assertLockedRoute(wireAuthority);
    const saved = await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${receipt}],${{ requestHash: digest, state: "completed", response: result }}::jsonb)
      where id=${turnId} and status='done' and action_receipts->${receipt}->>'requestHash'=${digest} and action_receipts->${receipt}->>'state'='processing' returning id`;
    if (!saved.length) throw new Error("Action ownership changed before completion");
  };

  let replay: StoredRelay | null | Response;
  try {
    replay = (await sql.begin(async (tx) => {
      const turn = await lock(tx);
      const rawReceipts = turn.action_receipts ?? {};
      const receiptsObj = readPlainObject(rawReceipts);
      if (!receiptsObj) return json({ error: "action_unresolved", retryable: false }, 409);
      if (Object.hasOwn(receiptsObj, receipt)) {
        const prior = readPlainObject(receiptsObj[receipt]);
        if (!prior) return json({ error: "action_unresolved", retryable: false }, 409);
        if (prior.requestHash !== digest) return json({ error: "action_conflict", retryable: false }, 409);
        if (prior.state !== "completed") return json({ error: "action_unresolved", retryable: false }, 409);
        const parsedPrior = parseStoredRelay(prior.response);
        if (!parsedPrior) return json({ error: "action_unresolved", retryable: false }, 409);
        return parsedPrior;
      }
      if (Object.keys(receiptsObj).length >= 16) {
        return json({ error: "action_limit", retryable: false }, 429);
      }
      await tx`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${receipt}],${{ requestHash: digest, state: "processing" }}::jsonb) where id=${turnId}`;
      return null;
    })) as StoredRelay | null | Response;
  } catch (error) {
    if (error instanceof ClockInvalidError) return json({ error: "unavailable" }, 503);
    if (error instanceof RouteAuthorityExpiredError) {
      return json({ error: "route_authority_invalid", retryable: false }, 403);
    }
    return json({ error: "membership_unavailable", retryable: false }, 403);
  }
  if (replay instanceof Response) return replay;
  if (replay) {
    await runtime.projectRecordedAges(memberId).catch(() => undefined);
    return json(await answer(sql, app, replay, true));
  }

  let sideEffectCommitted = false;
  try {
    const request = parseRelayRequest(text);
    const threadId =
      itemId ?? (await runtime.readState((net) => net.relayMatch(memberId as MemberId)?.id ?? null));
    const swapWithdrawn = withdrawsSwap(text);
    if (swapWithdrawn && request.kind !== "text") {
      assertLockedRoute(wireAuthority);
      await runtime.unitOfWork((net) => {
        net.relayCancelSwap(memberId as MemberId);
        runtime.unit.completeAction = async (tx) => {
          await lock(tx);
          assertLockedRoute(wireAuthority);
        };
      });
      sideEffectCommitted = true;
    }
    const photoStored = (photo: PhotoRelayAnswer): StoredRelay => ({
      decision: photo.status === "unavailable" || photo.status === "blocked" ? "block" : "none",
      notice: photo.text,
    });
    const share = request.kind === "contact_share";
    let photoFinishValidated = false;
    const rawPhoto = await photoRequestFn.call(d, {
      app,
      personId,
      memberId,
      text,
      threadId,
      inboundId: `in:${channel}:${messageId}`,
      photoAsked: request.kind === "photo",
      finish: async (tx) => {
        photoFinishValidated = false;
        await lock(tx);
        return async (rawAnswer) => {
          const checkedAnswer = parsePhotoRelayAnswer(rawAnswer);
          if (!checkedAnswer) throw new Error("Invalid photo relay answer");
          photoFinishValidated = true;
          if (share) return;
          await complete(tx, photoStored(checkedAnswer));
        };
      },
    });
    if (photoFinishValidated) sideEffectCommitted = true;
    let photo: PhotoRelayAnswer | undefined;
    if (rawPhoto !== undefined) {
      photo = parsePhotoRelayAnswer(rawPhoto);
      if (!photo) throw new Error("Invalid photo relay answer");
    }
    const photoNotice =
      share && photo && photo.text !== PHOTO_RELAY_TEXT.noneToWithdraw ? photo.text : "";
    let result: StoredRelay;
    if (photo && !share) {
      result = photoStored(photo);
      if (swapWithdrawn && request.kind === "text") {
        assertLockedRoute(wireAuthority);
        await runtime.unitOfWork((net) => {
          net.relayCancelSwap(memberId as MemberId);
          runtime.unit.completeAction = async (tx) => {
            await lock(tx);
            assertLockedRoute(wireAuthority);
          };
        });
        sideEffectCommitted = true;
      }
    } else if (request.kind === "photo") {
      result = photoStored({ status: "unavailable", text: PHOTO_RELAY_TEXT.unavailable });
      await sql.begin(async (tx) => {
        await lock(tx);
        await complete(tx, result);
      });
      sideEffectCommitted = true;
    } else if (request.kind === "none" && swapWithdrawn) {
      result = await runtime.unitOfWork(async (net) => {
        net.relayCancelSwap(memberId as MemberId);
        const r: StoredRelay = { decision: "none", notice: NOTICE.withdrawn };
        runtime.unit.completeAction = async (tx) => {
          await lock(tx);
          await complete(tx, r);
        };
        return r;
      });
      sideEffectCommitted = true;
    } else if (request.kind === "none") {
      result = { decision: "none", notice: "" };
      await sql.begin(async (tx) => {
        await lock(tx);
        await complete(tx, result);
      });
      sideEffectCommitted = true;
    } else {
      const key = `r_${receipt.slice(0, 32)}`;
      const kind = request.kind;
      const body = request.kind === "text" ? request.body : undefined;
      const targetName = request.targetName;
      type PrecomputedClassifier =
        | { input: RelayClassifierInput; ok: true; output: RelayClassifierOutput }
        | { input: RelayClassifierInput; ok: false; error: unknown };
      let precomputed: PrecomputedClassifier | undefined;
      if (kind === "text" && body !== undefined) {
        const trimmed = body.trim();
        const metNow = trimmed ? advanceNow() : undefined;
        if (trimmed && metNow === undefined) throw new ClockInvalidError();
        const preInput = trimmed
          ? await runtime.readState((net) => {
              const match = net.relayMatch(memberId as MemberId, itemId ?? undefined, targetName);
              if (!match) return undefined;
              const state = net.exportState();
              if (state.opps.some((opp) => opp.id === match.id && opp.teenRuleAt !== undefined)) {
                return undefined;
              }
              if (state.relay?.log?.some((r) => r.itemId === key)) return undefined;
              if (isPanicHaltedState(state.relay, match.participants, match.id)) return undefined;
              const members = net.memberList();
              const sender = members.find((m) => m.id === memberId);
              const otherId = match.participants.find((p) => p !== memberId);
              const recipient = otherId ? members.find((m) => m.id === otherId) : undefined;
              if (
                !sender ||
                !recipient ||
                sender.minor ||
                recipient.minor ||
                sender.optedOut ||
                recipient.optedOut
              ) {
                return undefined;
              }
              const met = match.metAt !== undefined && match.metAt <= metNow!;
              if (trimmed.length > RELAY_LIMITS.maxChars) return undefined;
              const ruled = classifyRelayText(trimmed);
              const hasRuleBlock =
                ruled.minorSignal ||
                ruled.codes.some((code) => !(code.startsWith("offplatform:") && met));
              if (hasRuleBlock || relayGuard().check(trimmed).length > 0) return undefined;
              const thread = state.relay?.threads?.find((t) => t.id === match.id);
              const context = (thread?.messages ?? [])
                .map((x) => x.rendered)
                .filter((x): x is string => !!x)
                .slice(-4);
              return { text: trimmed, kind: "text" as const, context, met };
            })
          : undefined;
        if (preInput) {
          try {
            precomputed = {
              input: preInput,
              ok: true,
              output: await hookForFn.call(d, app)(preInput),
            };
          } catch (error) {
            precomputed = { input: preInput, ok: false, error };
          }
        }
      }
      const sameClassifierInput = (a: RelayClassifierInput, bInput: RelayClassifierInput) =>
        a.kind === bInput.kind &&
        a.text === bInput.text &&
        !!a.met === !!bInput.met &&
        (a.context?.length ?? 0) === (bInput.context?.length ?? 0) &&
        (a.context ?? []).every((line, i) => line === bInput.context?.[i]);
      const hook: RelayClassifierHook = async (input) => {
        if (precomputed && sameClassifierInput(precomputed.input, input)) {
          if (precomputed.ok) return precomputed.output;
          throw precomputed.error;
        }
        return hookForFn.call(d, app)(input);
      };
      result = await runtime.unitOfWork(async (net) => {
        const match = net.relayMatch(memberId as MemberId, itemId ?? undefined, targetName);
        const canonical = match ? await runtime.relayParties([...match.participants]) : undefined;
        const outcome = await net.relayRequest(
          {
            itemId: key,
            from: memberId as MemberId,
            kind,
            ...(body !== undefined ? { text: body } : {}),
            ...(targetName !== undefined ? { targetName } : {}),
            ...(itemId !== null ? { matchId: itemId } : {}),
          },
          {
            hook,
            contactOf: (id) => runtime.addressOf(id),
            ...(canonical ? { canonical } : {}),
          },
        );
        const shared = stored(outcome);
        const r = photoNotice
          ? { ...shared, notice: `${photoNotice} ${shared.notice}`.trim() }
          : shared;
        runtime.unit.completeAction = async (tx) => {
          await lock(tx);
          await complete(tx, r);
        };
        return r;
      });
      sideEffectCommitted = true;
    }
    if (request.kind === "text") {
      await runtime.projectRecordedAges(memberId).catch(() => undefined);
    }
    return json(await answer(sql, app, result, false));
  } catch (error) {
    if (error instanceof RouteAuthorityExpiredError) {
      if (!sideEffectCommitted) {
        await sql`update platform.inbound set action_receipts=action_receipts - ${receipt}
          where id=${turnId} and status='done' and action_receipts->${receipt}->>'requestHash'=${digest} and action_receipts->${receipt}->>'state'='processing'`.catch(
          () => undefined,
        );
      } else {
        await sql`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${receipt}],${{ requestHash: digest, state: "unresolved" }}::jsonb)
          where id=${turnId} and status='done' and action_receipts->${receipt}->>'requestHash'=${digest} and action_receipts->${receipt}->>'state'='processing'`.catch(
          () => undefined,
        );
      }
      return json({ error: "route_authority_invalid", retryable: false }, 403);
    }
    await sql`update platform.inbound set action_receipts=jsonb_set(action_receipts,array[${receipt}],${{ requestHash: digest, state: "unresolved" }}::jsonb)
      where id=${turnId} and status='done' and action_receipts->${receipt}->>'requestHash'=${digest} and action_receipts->${receipt}->>'state'='processing'`.catch(
      () => undefined,
    );
    return json({ error: "action_unresolved", retryable: false }, 409);
  }
}
