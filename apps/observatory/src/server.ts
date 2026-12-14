#!/usr/bin/env -S node --import=tsx
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { CITY_IDS, devLoopbackUrl, isCity, isDevLoopbackAllowed, isLoopbackHostname, isSimulationLoopbackAllowed, RealClock, resolveDevLoopbackUrl, type City, type Clock, type TrajectoryKind, type TrajectoryQuery, type TrajectoryStatus } from "@thenetwork/core";
import type { UnifiedChaosRule } from "@thenetwork/sim";
import {
  exportAnalyticsPayload, normalizeSliceQuery, normalizeTimeSeriesGranularity, parseAnalyticsFilter, validateReadOnlyAnalyticsSql,
  type EmulatorManifestEntryView, type EmulatorManifestResponse, type MockTrafficEntry,
} from "./analytics.ts";
import { serveHttp, type HttpServer as Server, type ServerWebSocket } from "../../../packages/core/src/runtime/http.ts";
import { buildWebRoutes } from "./web-assets.ts";
import { initial as initialRoute, staffMemberAccess, staffRevealMinutesAccepted, staffStepAdmitted, staffStepRoles, step as stepStaffRoute, type StaffStep } from "../../../packages/core/src/generated/staffPermissions.ts";
import { staffReadMayDedupe, staffRevealMayDisclose } from "../../../packages/core/src/generated/consoleMemberView.ts";
import { monthlyGatheringConsoleAllowed } from "../../../packages/core/src/generated/monthlyGathering.ts";
import { identityServed, startNeedsDurableAudit, startRefused, tokensAccepted, type PlatformEnv } from "../../../packages/core/src/generated/staffSignIn.ts";
import { readCappedText } from "../../../packages/platform/src/body.ts";
import { maskPii } from "../../../packages/core/src/pii.ts";
import { Lab, LAB_LIMITS, LabQueueFullError, validateLab, type LabOptions } from "./lab.ts";
import { runDiff } from "./runDiff.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { APP_IDS, appUrlEnv, consoleApps, DEFAULT_APP, DOMAIN_IDS, DOMAIN_TO_APP, inferDomain, isAppId, isDomainId, slaHours, toNetworkReason, type AppId, type DomainId } from "./apps.ts";
import { appProfile, hasDatingData, memberFacets, photosAllowed } from "./appProfile.ts";
import { countsMember, countsOpp, shapeDelta, shapeState, viewClass, type ViewClass } from "./shape.ts";
import { appHealth } from "./health.ts";
import { PeopleView, peopleUrl } from "./people.ts";
import { CostView } from "./ops.ts";
import { gatheringId, type GatheringRequest } from "./gatherings.ts";
import { staffStepRoutes } from "./staffSteps.ts";
import {
  AccessVerifier, allowed, appsFor, authenticateStaff, canCrossApp, createAudit, domainsFor, globalRolesFor, hasDomainRole, hasEverywhere, parseRoles, parseTokenGrants, PgStaffRoles, rolesFor, ssoGrants, staffUser,
  type AccessConfig, type AuditSink,
} from "./staff.ts";
import type { GameOptions } from "./sources/game.ts";
import { HIDDEN_MESSAGE, RealSource, type RealOptions } from "./sources/real.ts";
import { isTimeout, PreviewUnavailableError, SERVICE_TIMEOUT, serviceFromEnv, ServiceUnreachableError } from "./sources/service.ts";
import { historyQuery, type DataSource } from "./sources/source.ts";
import type { AppHealth, AuditEntry, ControlCommand, ControlResult, EnvInfo, Mode, ObsCitySummary, ObsDelta, ObsEdge, ObsFeedItem, ObsMember, ObsOpportunity, ObsRequest, ObsState, ObsStats, RevealGrant, SafetyAction, SafetyInfo, SearchHit, StaffRole, StaffUser } from "./types.ts";
import type { AgeEvidence, AutonomousCorporation } from "../../../packages/corporation/src/index.ts";
import {
  buildCorporationOverview,
  ObservatoryCorporationRuntime,
  type CorporationCycleOptions,
  type CorporationOverview,
} from "./corporation.ts";
import { isValidNcmecSeverity, TsIncidentRunbook } from "./ts-runbook.ts";

export { buildCorporationOverview, type CorporationOverview };

export interface ServerOptions {
  port?: number;
  hostname?: string;
  token?: string;
  tokens?: string;
  trustCfAccess?: boolean;
  roles?: string;
  staffRolesUrl?: string | false;
  cfAccess?: Partial<AccessConfig>;
  platformEnv?: string;
  realOnly?: boolean;
  audit?: { url?: string; dir?: string } | AuditSink;
  lab?: LabOptions;
  allowedOrigins?: string[];
  mode?: Mode;
  clock?: Clock;
  game?: GameOptions;
  real?: RealOptions & { appUrls?: Partial<Record<AppId, string>> };
  peopleUrl?: string | false;
  development?: boolean;
  minTokenLength?: number;
  socketCheckMs?: number;
  staffRolesEveryMs?: number;
  mockServicesUrl?: string | false;
  tileUrl?: string;
  corporation?: AutonomousCorporation;
}

export interface ObservatoryServer {
  server: Server<WsData>; url: string;
  token?: string; openUrl: string;
  mode(): Mode;
  source(mode?: Mode, app?: AppId): Promise<DataSource>;
  setMode(mode: Mode): Promise<void>;
  audit: AuditSink;
  lab: Lab;
  corporation: AutonomousCorporation;
  stop(): Promise<void>;
}

const TOPIC = "obs";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const ANY_INTERFACE = new Set(["0.0.0.0", "::", "[::]"]);
export const REVEAL_MAX_MINUTES = 15;
export const READ_AUDIT_DEDUPE_MS = 60_000;
const DEDUPED_READS = new Set([
  "read_member",
  "read_timeline",
  "read_analytics",
  "read_mock_traffic",
  "read_mock_chaos",
  "read_mock_manifest",
  "read_mock_requests",
  "read_mock_state",
  "read_mock_fault",
  "read_mock_citizens",
  "read_corporation_overview",
]);
export const PERSON_REASON_MIN = 5;
export const REVIEW_SECONDS_MAX = 1800;
export const WS_TICKET_MS = 30_000;
const PHOTO_PREVIEW_MS = 5 * 60_000;
const PHOTO_ITEM = /^pri_[a-f0-9]{32}$/;
export const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};
export const WS_EXPIRED = 4401, WS_FORBIDDEN = 4403;
/** Transport-level cap for all Observatory HTTP bodies (256 KiB) and per-route JSON cap (64 KiB). */
export const MAX_API_BODY_BYTES = 256 * 1024;
export const MAX_JSON_BODY_BYTES = 64 * 1024;
/** Largest signed 32-bit setTimeout delay in Node.js (~24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Redact credentials, tokens, URLs, phones and other PII before writing an error to stderr. */
export function redactLogError(e: unknown): string {
  const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  const stripped = raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, "$1[redacted]@")
    .replace(/\b(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/([?&](?:token|ticket|key|secret|password|auth)=)[^&\s]+/gi, "$1[redacted]");
  return maskPii(stripped);
}
/** The client says which mode it acts in; a command for a mode that is no longer on is refused (audit observatory-21). */
export const MODE_HEADER = "x-observatory-mode";

interface WsData { app: AppId; user: StaffUser; cls: ViewClass; truth: boolean; grantsKey: string }

const MANIFEST_URL = new URL("../../../emulators/manifest.json", import.meta.url);
const DEFAULT_OFFLINE_TILE_URL = "/api/tiles/{z}/{x}/{y}.svg";

function resolveTileUrl(override?: string): string {
  const raw = (override ?? process.env.OBSERVATORY_TILE_URL ?? "").trim();
  if (!raw) return DEFAULT_OFFLINE_TILE_URL;
  if ((raw.startsWith("/") && !raw.startsWith("//")) || /^https?:\/\//i.test(raw)) return raw;
  return DEFAULT_OFFLINE_TILE_URL;
}

const CHAOS_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function isValidChaosId(id: string): boolean {
  return CHAOS_ID_RE.test(id) && id !== "." && id !== "..";
}

function validateChaosFaultPayload(fault: unknown): string | null {
  if (!fault || typeof fault !== "object" || Array.isArray(fault)) return "chaos rule fault must be an object";
  const rec = fault as Record<string, unknown>;
  if (typeof rec.kind !== "string" || !rec.kind.trim()) return "chaos rule fault.kind is required";
  if (rec.kind === "http_error") {
    const st = rec.status;
    if (typeof st !== "number" || !Number.isInteger(st) || st < 100 || st > 599) {
      return "chaos http_error status must be an integer between 100 and 599";
    }
  }
  return null;
}

function validateControlFaultPayload(body: Record<string, unknown>): string | null {
  if (body.clear === true) return null;
  const items: Record<string, unknown>[] = Array.isArray(body.rules)
    ? body.rules.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)))
    : [body];
  if (Array.isArray(body.rules) && (body.rules.length > 20 || items.length !== body.rules.length)) {
    return "rules must be an array of at most 20 fault rule objects";
  }
  for (const item of items) {
    if (item.path !== undefined) {
      if (typeof item.path !== "string" || item.path.length > 512) return "fault path must be a string up to 512 characters";
    }
    if (item.status !== undefined) {
      const st = Number(item.status);
      if (!Number.isInteger(st) || st < 100 || st > 599) return "fault status must be an integer between 100 and 599";
    }
    if (item.delayMs !== undefined || item.delay_ms !== undefined) {
      const delay = Number(item.delayMs ?? item.delay_ms);
      if (!Number.isFinite(delay) || delay < 0 || delay > 30_000) return "fault delayMs must be between 0 and 30000";
    }
    if (item.remaining !== undefined || item.times !== undefined) {
      const rem = Number(item.remaining ?? item.times);
      if (!Number.isInteger(rem) || rem < 0 || rem > 10_000) return "fault remaining must be an integer between 0 and 10000";
    }
    if (item.probability !== undefined) {
      const prob = Number(item.probability);
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) return "fault probability must be between 0 and 1";
    }
  }
  return null;
}

function normalizeControlRequests(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (!item || typeof item !== "object") return item;
    const rec = item as Record<string, unknown>;
    const ts = typeof rec.ts === "number" && Number.isFinite(rec.ts)
      ? rec.ts
      : typeof rec.at === "number" && Number.isFinite(rec.at)
        ? rec.at
        : undefined;
    return ts !== undefined && rec.ts === undefined ? { ...rec, ts } : rec;
  });
}

async function fetchMockUpstream(url: string, init?: RequestInit): Promise<Response | null> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  } catch {
    return null;
  }
}

function renderOfflineMapTile(z: number, x: number, y: number): string {
  const major = ((x + y) & 1) === 0 ? "#121720" : "#10151e";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">`
    + `<rect width="256" height="256" fill="${major}"/>`
    + `<path d="M64 0V256M128 0V256M192 0V256M0 64H256M0 128H256M0 192H256" stroke="#1b2330" stroke-width="1"/>`
    + `<path d="M0 0H256V256H0Z" fill="none" stroke="#243041" stroke-width="1"/>`
    + `<text x="8" y="18" fill="#3a4a61" font-family="monospace" font-size="10">${z}/${x}/${y}</text>`
    + `</svg>`;
}

function normalizeRawTrafficEntries(rawEntries: unknown[]): MockTrafficEntry[] {
  const entries: MockTrafficEntry[] = [];
  for (let idx = 0; idx < rawEntries.length; idx++) {
    const raw = rawEntries[idx];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const seq = typeof rec.seq === "number" && Number.isFinite(rec.seq) ? rec.seq : idx + 1;
    const ts = typeof rec.simTimeMs === "number" && Number.isFinite(rec.simTimeMs)
      ? rec.simTimeMs
      : typeof rec.ts === "number" && Number.isFinite(rec.ts)
        ? rec.ts
        : 0;
    const chaosApplied = typeof rec.chaosApplied === "string" && rec.chaosApplied
      ? rec.chaosApplied
      : typeof rec.chaosRuleId === "string" && rec.chaosRuleId
        ? rec.chaosRuleId
        : undefined;
    const webhookTriggered = Array.isArray(rec.webhookTriggered)
      ? rec.webhookTriggered.map(v => String(v))
      : undefined;
    entries.push({
      id: typeof rec.id === "string" && rec.id ? rec.id : String(seq),
      seq,
      ts,
      service: typeof rec.service === "string" ? rec.service : "unknown",
      method: typeof rec.method === "string" ? rec.method : "GET",
      path: typeof rec.path === "string" ? rec.path : "/",
      status: typeof rec.status === "number" && Number.isFinite(rec.status) ? rec.status : 0,
      latencyMs: typeof rec.latencyMs === "number" && Number.isFinite(rec.latencyMs) ? rec.latencyMs : 0,
      ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
      ...(chaosApplied ? { chaosRuleId: chaosApplied, chaosApplied } : {}),
      webhook: Boolean((webhookTriggered && webhookTriggered.length > 0) || rec.webhook),
      ...(webhookTriggered && webhookTriggered.length > 0 ? { webhookTriggered } : {}),
    });
  }
  return entries;
}

function grantsFingerprint(u: StaffUser, app: AppId, m: Mode): string {
  return app === "ntwrk"
    ? u.grants.map(g => `${g.role}@${g.app}`).sort().join(",")
    : [...rolesFor(u, app, m)].sort().join(",");
}

const SIM: readonly StaffRole[] = ["reviewer", "safety", "engineer"];
const MOCK_WRITE_ROLES: readonly StaffRole[] = ["engineer"];
export const CONTROL_ROLES: Readonly<Record<ControlCommand["type"], readonly StaffRole[]>> = {
  play: SIM, pause: SIM, speed: SIM, step: SIM, propose: SIM, takeover: SIM, reply: SIM, say: SIM, god: SIM, peek: SIM, lens: ["safety"], check_scenario: SIM,
  set_response_mode: SIM, set_llm_budget: SIM, trigger_chaos: SIM, clear_chaos: SIM, trigger_world_event: SIM, teen_stop: ["safety"],
  review: ["reviewer"], matching: [], reset: [],
  refresh: ["reviewer", "safety", "analyst"], shadow_run: ["analyst"],
};
const LAB_ROLES: readonly StaffRole[] = ["analyst", "engineer"];
const ANALYTICS_ROLES: readonly StaffRole[] = ["analyst", "safety", "reviewer", "engineer"];
const TRAJECTORY_ROLES: readonly StaffRole[] = ["analyst", "safety", "engineer"];
const SQL_ROLES: readonly StaffRole[] = ["analyst", "engineer"];
const QUIET = new Set(["play", "pause", "speed", "step", "refresh"]);
const GAME_ONLY = new Set([
  "play", "pause", "speed", "step", "propose", "takeover", "reply", "say", "god", "peek", "lens", "check_scenario", "reset",
  "set_response_mode", "set_llm_budget", "trigger_chaos", "clear_chaos", "trigger_world_event", "teen_stop",
]);

const LOCAL_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const remoteDb = (url: string) => { try { return !LOCAL_DB_HOSTS.has(new URL(url).hostname.toLowerCase()); } catch { return true; } };

const PLATFORM_ENVS: Readonly<Record<string, PlatformEnv>> = { dev: "EnvDev", staging: "EnvStaging", production: "EnvProduction" };

function platformEnvOf(raw: string | undefined): PlatformEnv {
  const value = raw?.trim();
  if (!value) return "EnvUnset";
  return Object.hasOwn(PLATFORM_ENVS, value) ? PLATFORM_ENVS[value]! : "EnvUnknown";
}

export function deployGuard(o: { realOnly: boolean; trustCfAccess: boolean; platformEnv?: string; databaseUrls: (string | undefined)[]; serviceUrl?: string; audit: AuditSink["kind"] }): string | undefined {
  const remote = o.databaseUrls.some(u => !!u && remoteDb(u)) || (!!o.serviceUrl && remoteDb(o.serviceUrl));
  const env = platformEnvOf(o.platformEnv);
  const named = o.platformEnv?.trim();
  const why = o.realOnly ? "OBSERVATORY_REAL_ONLY=1" : "a database or Network service that is not on this machine";
  if (!startRefused(o.realOnly, remote, env, o.trustCfAccess)) {
    if (startNeedsDurableAudit(o.realOnly, remote, env, o.audit === "postgres")) return `a deployed console (${why}, PLATFORM_ENV ${named}) needs OBSERVATORY_AUDIT_DATABASE_URL (a redeploy loses the file audit log)`;
    return undefined;
  }
  const access = "needs Cloudflare Access: OBSERVATORY_TRUST_CF_ACCESS=1 with OBSERVATORY_CF_ACCESS_TEAM and OBSERVATORY_CF_ACCESS_AUD";
  if (env === "EnvUnset") return `real data (${why}) needs PLATFORM_ENV (dev, staging or production)`;
  if (env === "EnvUnknown") return `unknown PLATFORM_ENV "${named}" (dev, staging or production)`;
  if (env !== "EnvDev") return `a deployed console (${why}, PLATFORM_ENV ${named}) ${access}`;
  return `PLATFORM_ENV=dev with a database or Network service that is not on this machine ${access} (tokens are for local databases only)`;
}

function hostnameOf(hostOrUrl: string): string | undefined {
  try { return new URL(hostOrUrl.includes("://") ? hostOrUrl : `http://${hostOrUrl}`).hostname.toLowerCase(); } catch { return undefined; }
}

export async function createServer(opts: ServerOptions = {}): Promise<ObservatoryServer> {
  const clock: Clock = opts.clock ?? opts.real?.clock ?? new RealClock();
  const tsRunbook = new TsIncidentRunbook(clock);
  const realOnly = opts.realOnly ?? process.env.OBSERVATORY_REAL_ONLY === "1";
  let mode: Mode = realOnly ? "real" : opts.mode ?? "game";
  let modeRevision = 0;
  const sla = slaHours();
  const sources = new Map<string, DataSource>();
  const starting = new Map<string, Promise<DataSource>>();
  const unsub = new Map<string, () => void>();
  let server!: Server<WsData>;
  const key = (m: Mode, app: AppId) => `${m}:${app}`;

  const sockets = new Set<ServerWebSocket<WsData>>();
  /** Per-socket SSO expiry timers, cleared on close and server stop. */
  const expiryTimers = new Map<ServerWebSocket<WsData>, ReturnType<typeof setTimeout>>();
  const clearExpiryTimer = (ws: ServerWebSocket<WsData>) => {
    const t = expiryTimers.get(ws);
    if (t) { clearTimeout(t); expiryTimers.delete(ws); }
  };
  const safeSend = (ws: ServerWebSocket<WsData>, payload: string): boolean => {
    try {
      ws.send(payload);
      return true;
    } catch {
      clearExpiryTimer(ws);
      sockets.delete(ws);
      return false;
    }
  };
  const scheduleExpiry = (ws: ServerWebSocket<WsData>) => {
    clearExpiryTimer(ws);
    const exp = ws.data.user.expiresAt;
    if (exp === undefined) return;
    const delay = Math.min(Math.max(0, exp - clock.now()) + 50, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      expiryTimers.delete(ws);
      if (!sockets.has(ws)) return;
      if (recheck(ws) !== "closed" && ws.data.user.expiresAt !== undefined && ws.data.user.expiresAt > clock.now()) {
        scheduleExpiry(ws);
      }
    }, delay);
    timer.unref?.();
    expiryTimers.set(ws, timer);
  };
  const broadcast = (m: Mode, app: AppId, d: ObsDelta) => {
    if (m !== mode || !server) return;
    const clockOnly = !d.reset && !d.members && !d.edges && !d.opportunities && !d.feed && !d.stats && !d.engineRuns
      && !d.env && !d.removedOpportunities && !d.game && !d.requests && !d.network;
    const clock = clockOnly ? JSON.stringify({ type: "clock", app, clock: d.clock, version: d.version }) : undefined;
    const made = new Map<string, string>();
    for (const ws of [...sockets]) {
      const w = ws.data;
      if (w.app !== app || recheck(ws, d) !== "ok") continue;
      if (clock) {
        safeSend(ws, clock);
        continue;
      }
      const viewKey = `${w.cls}|${w.truth}`;
      let msg = made.get(viewKey);
      if (!msg) { msg = JSON.stringify({ type: "delta", mode: m, app, delta: withAuth(shapeDelta(d, w.cls, w.truth)) }); made.set(viewKey, msg); }
      safeSend(ws, msg);
    }
  };

  async function source(m: Mode = mode, app: AppId = DEFAULT_APP): Promise<DataSource> {
    if (m === "game" && realOnly) throw new Error("game mode is off on this server (OBSERVATORY_REAL_ONLY=1)");
    const k = key(m, app);
    const have = sources.get(k);
    if (have) return have;
    const pending = starting.get(k);
    if (pending) return pending;
    const start = (async () => {
      const s: DataSource = m === "game"
        ? new (await import("./sources/game.ts")).GameSource({
            ...(devLoopbackMockUrl && opts.game?.mockServicesUrl === undefined ? { mockServicesUrl: devLoopbackMockUrl } : {}),
            ...opts.game,
            app,
          })
        : new RealSource({
            ...opts.real,
            clock,
            app,
            ...(opts.real?.appUrls?.[app] ? { appUrl: opts.real.appUrls[app] } : {}),
          });
      await s.init();
      sources.set(k, s);
      unsub.set(k, s.subscribe(d => broadcast(m, app, d)));
      return s;
    })();
    starting.set(k, start);
    // A start that failed is not kept: the next call tries again.
    start.catch(() => { if (starting.get(k) === start) starting.delete(k); });
    return start;
  }

  async function setMode(m: Mode) {
    if (m !== "game" && m !== "real") throw new Error(`unknown mode ${m}`);
    if (m === "game" && realOnly) throw new Error("game mode is off on this server (OBSERVATORY_REAL_ONLY=1)");
    if (mode === m && sources.has(key(m, DEFAULT_APP))) return;
    await source(m, DEFAULT_APP);
    if (m === "real") for (const app of APP_IDS) await sources.get(key("game", app))?.control({ type: "pause" });
    mode = m;
    modeRevision++;
    reveals.clear();
    pendingReveals.clear();
    photoPreviews.clear();
    for (const ws of [...sockets]) recheck(ws);
    server?.publish(TOPIC, JSON.stringify({ type: "mode", mode: m }));
  }

  const json = (data: unknown, status = 200, extra?: Record<string, string>) => Response.json(data, { status, headers: { ...SECURITY_HEADERS, ...extra } });
  /** Read a JSON request body with a hard byte cap; oversized bodies return 413 with security headers. */
  async function readJsonBody<T>(req: Request, fallback: T, max = MAX_JSON_BODY_BYTES): Promise<{ body: T } | Response> {
    const raw = await readCappedText(req, max);
    if (raw === "too_large") return json({ ok: false, error: "request body too large", code: "body_too_large" }, 413);
    if (!raw.trim()) return { body: fallback };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (fallback !== null && typeof fallback === "object" && (parsed === null || typeof parsed !== "object")) return { body: fallback };
      return { body: parsed as T };
    } catch { return { body: fallback }; }
  }
  /** A failure inside a route: logged with a reference, never sent to the browser as is (audit observatory-13). */
  const fail = (e: unknown) => {
    const ref = randomBytes(4).toString("hex");
    console.error(`Observatory: request failed (ref ${ref}): ${redactLogError(e)}`);
    return json({ error: `internal error (ref ${ref})`, code: "internal" }, 500);
  };

  const hostname = opts.hostname ?? process.env.OBSERVATORY_HOST ?? "127.0.0.1";
  const tokens = parseTokenGrants(opts.tokens ?? process.env.OBSERVATORY_TOKENS, { explicitApp: process.env.NODE_ENV === "production" || process.env.PLATFORM_ENV === "production", minLength: opts.minTokenLength ?? 32 });
  const trustCfAccess = opts.trustCfAccess ?? process.env.OBSERVATORY_TRUST_CF_ACCESS === "1";
  const auditKind: AuditSink["kind"] = opts.audit && "write" in opts.audit ? opts.audit.kind : (opts.audit?.url ?? process.env.OBSERVATORY_AUDIT_DATABASE_URL) ? "postgres" : "file";
  const refusal = deployGuard({
    realOnly, trustCfAccess, audit: auditKind, platformEnv: opts.platformEnv ?? process.env.PLATFORM_ENV,
    databaseUrls: [opts.real?.url ?? process.env.NETWORK_DATABASE_URL ?? process.env.DATABASE_URL,
      ...APP_IDS.map(a => opts.real?.appUrls?.[a] ?? process.env[appUrlEnv(a)]), process.env.OBSERVATORY_PLATFORM_DATABASE_URL,
      typeof opts.peopleUrl === "string" ? opts.peopleUrl : undefined, typeof opts.staffRolesUrl === "string" ? opts.staffRolesUrl : undefined],
    serviceUrl: (opts.real?.service === false ? undefined : opts.real?.service ?? serviceFromEnv())?.url,
  });
  if (refusal) throw new Error(`refusing to start: ${refusal}`);
  if (!tokensAccepted(trustCfAccess) && (tokens.size || opts.token || process.env.OBSERVATORY_TOKEN)) console.warn("Observatory: single sign-on is on, so OBSERVATORY_TOKENS and OBSERVATORY_TOKEN are refused (each person signs in as themselves)");
  const roles = parseRoles(opts.roles ?? process.env.OBSERVATORY_ROLES);
  const adminToken = opts.token ?? process.env.OBSERVATORY_TOKEN ?? (tokens.size || !tokensAccepted(trustCfAccess) ? undefined : randomBytes(24).toString("base64url"));
  if (adminToken && adminToken.length < (opts.minTokenLength ?? 32)) throw new Error(`OBSERVATORY_TOKEN is shorter than ${opts.minTokenLength ?? 32} characters`);
  if (adminToken) { const list = tokens.get(adminToken) ?? []; if (!list.some(g => g.role === "admin" && g.app === "*")) list.push({ role: "admin", app: "*" }); tokens.set(adminToken, list); }
  const cfAccessEnv = opts.platformEnv !== undefined ? { ...process.env, PLATFORM_ENV: opts.platformEnv } : process.env;
  const tileUrl = resolveTileUrl(opts.tileUrl);
  const rawMockUrl = opts.mockServicesUrl === false ? "" : (opts.mockServicesUrl ?? process.env.MOCK_SERVICES_URL ?? process.env.MARKETING_MOCK_BASE_URL ?? "");
  const devLoopbackMockUrl = isDevLoopbackAllowed(cfAccessEnv)
    ? (resolveDevLoopbackUrl(rawMockUrl, "", cfAccessEnv) || null)
    : null;
  const cfAccessCertsUrl = opts.cfAccess?.certsUrl ?? (resolveDevLoopbackUrl(process.env.OBSERVATORY_CF_ACCESS_CERTS_URL, "", cfAccessEnv) || undefined);
  const access = trustCfAccess ? new AccessVerifier({
    ...opts.cfAccess,
    team: opts.cfAccess?.team ?? process.env.OBSERVATORY_CF_ACCESS_TEAM ?? "",
    aud: opts.cfAccess?.aud ?? process.env.OBSERVATORY_CF_ACCESS_AUD ?? "",
    now: opts.cfAccess?.now ?? (() => clock.now()),
    ...(cfAccessCertsUrl ? { certsUrl: cfAccessCertsUrl } : {}),
  }) : undefined;
  const development = opts.development ?? process.env.NODE_ENV !== "production";
  const rawWebRoutes = await buildWebRoutes(development);
  const resolvedTileTemplate = (() => {
    if (!isSimulationLoopbackAllowed(cfAccessEnv)) return undefined;
    const explicit = cfAccessEnv.OBSERVATORY_TILE_URL?.trim();
    if (explicit) {
      if (explicit.startsWith("/") && !explicit.startsWith("//") && !/[\r\n"'<>]/.test(explicit)) {
        return explicit;
      }
      try {
        const parsed = new URL(explicit.replace(/\{[zxy]\}/g, "0"));
        if ((parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopbackHostname(parsed.hostname) && !parsed.username && !parsed.password && !/[\r\n"'<>]/.test(explicit)) {
          return explicit;
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
    const mockBase = devLoopbackUrl(cfAccessEnv.MOCK_SERVICES_URL ?? cfAccessEnv.MARKETING_MOCK_BASE_URL, cfAccessEnv);
    return mockBase ? `${mockBase}/tiles/{z}/{x}/{y}.png` : undefined;
  })();
  const webRoutes: Record<string, () => Response | Promise<Response>> = { ...rawWebRoutes };
  if (resolvedTileTemplate && rawWebRoutes["/"]) {
    const baseIndex = rawWebRoutes["/"];
    const escapedTile = resolvedTileTemplate.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const metaTag = `<meta name="observatory-tile-url" content="${escapedTile}">`;
    let loopbackTileOrigin: string | undefined;
    try {
      const parsed = new URL(resolvedTileTemplate.replace(/\{[zxy]\}/g, "0"));
      if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
        loopbackTileOrigin = parsed.origin;
      }
    } catch {
      loopbackTileOrigin = undefined;
    }
    webRoutes["/"] = async () => {
      const res = baseIndex();
      const html = await res.text();
      let patched = html.includes("</head>") ? html.replace("</head>", `  ${metaTag}\n</head>`) : `${metaTag}${html}`;
      if (loopbackTileOrigin) {
        patched = patched.replace("img-src 'self' blob: data: https:;", `img-src 'self' blob: data: https: ${loopbackTileOrigin};`);
      }
      return new Response(patched, { status: res.status, headers: res.headers });
    };
  }
  const rolesUrl = opts.staffRolesUrl === false ? undefined : opts.staffRolesUrl ?? (trustCfAccess && (realOnly || mode === "real") ? opts.real?.url ?? process.env.NETWORK_DATABASE_URL ?? process.env.DATABASE_URL : undefined);
  const rolesSql = rolesUrl ? new SQL({ url: rolesUrl, max: 1, idleTimeout: 30, connection: { default_transaction_read_only: "on", application_name: "network-observatory-roles" } }) : undefined;
  const reveals = new Map<string, RevealGrant>();
  const pendingReveals = new Map<string, symbol>();
  const photoPreviews = new Map<string, { token: string; until: number }>();
  function clearStaffGrants(email: string) {
    for (const grants of [reveals, pendingReveals, photoPreviews]) {
      for (const key of grants.keys()) if (key.startsWith(`${email}|`)) grants.delete(key);
    }
  }
  const stored = rolesSql ? new PgStaffRoles(rolesSql, opts.staffRolesEveryMs, undefined, () => clock.now(), clearStaffGrants) : undefined;
  await stored?.start();
  const auth = { tokens, trustCfAccess, roles, access, stored };
  const audit: AuditSink = opts.audit && "write" in opts.audit ? opts.audit : createAudit(opts.audit as { url?: string; dir?: string } | undefined);
  const lab = new Lab({ ...opts.lab, clock, disabled: realOnly });
  const corpRuntime = new ObservatoryCorporationRuntime({ corporation: opts.corporation });
  if (mode === "game" && !opts.corporation) await corpRuntime.seedInitialState();
  const corporation = corpRuntime.corporation;
  const pUrl = opts.peopleUrl === false ? undefined : opts.peopleUrl ?? opts.real?.url ?? peopleUrl();
  let people: PeopleView | undefined;
  const costs = new CostView();
  const revealKey = (u: StaffUser, app: AppId, memberId: string, readMode = mode) => `${u.id}|${readMode}|${app}|${memberId}`;
  const tickets = new Map<string, { user: StaffUser; app: AppId; until: number }>();
  const lensOn = new Set<string>();
  const truthFor = (u: StaffUser, app: AppId) => mode === "game" && lensOn.has(`${u.id}|${app}`) && allowed(u, CONTROL_ROLES.lens, app, mode);

  const allowedOrigins = new Set((opts.allowedOrigins ?? (process.env.OBSERVATORY_ALLOWED_ORIGINS ?? "").split(","))
    .map(o => o.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean));
  const allowedHosts = new Set([...LOOPBACK, ...[...allowedOrigins].map(hostnameOf).filter((h): h is string => !!h)]);
  if (!ANY_INTERFACE.has(hostname)) allowedHosts.add(hostname.toLowerCase());

  function siteCheck(req: Request): Response | undefined {
    const host = req.headers.get("host") ?? "";
    const name = hostnameOf(host);
    if (!name || !allowedHosts.has(name)) return json({ error: "host not allowed" }, 403);
    const origin = req.headers.get("origin");
    if (origin !== null) {
      const o = origin.replace(/\/+$/, "").toLowerCase();
      const own = `${new URL(req.url).protocol}//${host}`.toLowerCase();
      if (o !== own && !allowedOrigins.has(o)) return json({ error: "origin not allowed" }, 403);
    }
    return undefined;
  }
  async function identify(req: Request, identityCheck = false): Promise<StaffUser | Response> {
    const site = siteCheck(req);
    if (site) return site;
    const a = await authenticateStaff(req, auth);
    if (!("user" in a)) return json({ error: a.error }, a.status, {
      "x-observatory-auth": auth.trustCfAccess ? "sso" : "token",
      ...(a.status === 401 ? { "www-authenticate": "Bearer" } : {}),
    });
    if (a.user.expiresAt !== undefined && a.user.expiresAt <= clock.now()) return json({ error: "sign-in expired" }, 401, { "x-observatory-auth": a.user.via });
    if (!identityCheck && !identityServed(a.user.via === "sso", a.user.secondFactor === true)) {
      return json({ error: "sign in again through Cloudflare Access with a second factor", code: "second_factor_required" }, 403);
    }
    return a.user;
  }
  function recheck(ws: ServerWebSocket<WsData>, update?: ObsDelta): "ok" | "reset" | "closed" {
    const w = ws.data;
    if (w.user.expiresAt !== undefined && w.user.expiresAt <= clock.now()) {
      clearExpiryTimer(ws);
      try { ws.close(WS_EXPIRED, "sign-in expired"); } catch {}
      sockets.delete(ws);
      return "closed";
    }
    if (w.user.via === "sso") w.user = { ...staffUser(w.user.id, ssoGrants(w.user.id, auth), "sso"), ...(w.user.expiresAt !== undefined ? { expiresAt: w.user.expiresAt } : {}), secondFactor: w.user.secondFactor === true };
    const roles = rolesFor(w.user, w.app, mode);
    if (!roles.size) {
      clearExpiryTimer(ws);
      try { ws.close(WS_FORBIDDEN, `no role for ${w.app}`); } catch {}
      sockets.delete(ws);
      return "closed";
    }
    const cls = viewClass(roles);
    const truth = truthFor(w.user, w.app);
    const grantsKey = grantsFingerprint(w.user, w.app, mode);
    const changed = cls !== w.cls || truth !== w.truth || grantsKey !== w.grantsKey;
    if (changed) {
      if (update?.reset) {
        w.cls = cls;
        w.truth = truth;
        w.grantsKey = grantsKey;
        return "ok";
      }
      const position = update ?? sources.get(key(mode, w.app))?.state();
      if (position) {
        const delta = { reset: true, clock: position.clock, version: position.version };
        if (!safeSend(ws, JSON.stringify({ type: "delta", mode, app: w.app, delta }))) return "closed";
        w.cls = cls;
        w.truth = truth;
        w.grantsKey = grantsKey;
        return "reset";
      }
    }
    return "ok";
  }
  function decodeParam(raw: string | undefined, label = "id"): string | Response {
    if (raw === undefined) return json({ ok: false, error: `invalid ${label}` }, 400);
    try {
      return decodeURIComponent(raw);
    } catch {
      return json({ ok: false, error: `invalid ${label}` }, 400);
    }
  }
  function appOf(req: Request): AppId | Response {
    const v = new URL(req.url).searchParams.get("app");
    if (v === null || v === "") return DEFAULT_APP;
    return isAppId(v) ? v : json({ error: `unknown app "${v}" (one of ${APP_IDS.join(", ")})`, code: "unknown_app" }, 400);
  }
  function explicitAppParam(req: Request): AppId | undefined {
    const v = new URL(req.url).searchParams.get("app");
    return v && isAppId(v) ? v : undefined;
  }
  function parseDomainsParam(req: Request): DomainId[] | undefined | Response {
    const raw = new URL(req.url).searchParams.get("domains");
    if (raw === null) return undefined;
    const parts = raw.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return json({ error: `domains must include at least one of ${DOMAIN_IDS.join(", ")}`, code: "unknown_domain" }, 400);
    const chosen = new Set<DomainId>();
    for (const part of parts) {
      if (!isDomainId(part)) return json({ error: `unknown domain "${part}" (one of ${DOMAIN_IDS.join(", ")})`, code: "unknown_domain" }, 400);
      chosen.add(part);
    }
    return DOMAIN_IDS.filter(d => chosen.has(d));
  }
  const forbidden = (text: string) => json({ error: `forbidden: ${text}`, code: "forbidden" }, 403);
  const modeChanged = () => json({ ok: false, error: `the console switched to ${mode} mode: reload before you act`, code: "mode_changed" }, 409);
  type Req = Request & { params: Record<string, string> };
  type Handler = (req: Req, user: StaffUser, app: AppId, seen: Mode) => Response | Promise<Response>;
  type DomainHandler = (req: Req, user: StaffUser, app: AppId, seen: Mode, domains?: DomainId[]) => Response | Promise<Response>;
  const admitRoute = (req: Request, roles: StaffRole[], need: readonly StaffRole[] | undefined, appRoute: boolean, seen: Mode = mode) => {
    const said = req.headers.get(MODE_HEADER);
    const decision = stepStaffRoute(initialRoute, {
      type: "authorizeRoute", roles, requiredRoles: [...(need ?? [])],
      routeFacts: { appRoute, roleRestricted: need !== undefined, mutating: req.method !== "GET", hasModeHeader: !!said, matchesMode: said === seen },
    });
    return stepStaffRoute(decision, { type: "enterHandler" });
  };
  const guard = (h: Handler, need?: readonly StaffRole[]) => async (req: Req) => {
    const u = await identify(req);
    if (u instanceof Response) return u;
    const app = appOf(req);
    if (app instanceof Response) return app;
    const seen = mode;
    const route = admitRoute(req, [...rolesFor(u, app, seen)], need, true, seen);
    if (route.phase === "RouteRunning") {
      try { return await h(req, u, app, seen); } catch (e) { return fail(e); }
    }
    if (route.decision === "NeedsRole") return forbidden(`needs ${["admin", ...(need ?? [])].join(" or ")} for ${app}`);
    if (route.decision === "ModeChanged") return modeChanged();
    return forbidden(`no role for ${app}${seen === "real" && u.roles.includes("engineer") ? " (engineer: simulated worlds only)" : ""}`);
  };
  const domainGuard = (h: DomainHandler, need?: readonly StaffRole[]) => async (req: Req) => {
    const u = await identify(req);
    if (u instanceof Response) return u;
    const app = appOf(req);
    if (app instanceof Response) return app;
    const domains = parseDomainsParam(req);
    if (domains instanceof Response) return domains;
    const explicit = explicitAppParam(req);
    const seen = mode;
    if (domains === undefined || (explicit !== undefined && explicit !== DEFAULT_APP)) {
      const route = admitRoute(req, [...rolesFor(u, app, seen)], need, true, seen);
      if (route.phase === "RouteRunning") {
        try { return await h(req, u, app, seen, domains); } catch (e) { return fail(e); }
      }
      if (route.decision === "NeedsRole") return forbidden(`needs ${["admin", ...(need ?? [])].join(" or ")} for ${app}`);
      if (route.decision === "ModeChanged") return modeChanged();
      return forbidden(`no role for ${app}${seen === "real" && u.roles.includes("engineer") ? " (engineer: simulated worlds only)" : ""}`);
    }
    const said = req.headers.get(MODE_HEADER);
    if (req.method !== "GET" && said && said !== seen) return modeChanged();
    for (const d of domains) {
      if (!hasDomainRole(u, d, seen, need)) return forbidden(`no access to domain ${d}`);
    }
    try { return await h(req, u, app, seen, domains); } catch (e) { return fail(e); }
  };
  function unifiedAppsForDomains(u: StaffUser, seen: Mode, domains: readonly DomainId[], need?: readonly StaffRole[]): AppId[] {
    const permitted = (a: AppId) => {
      const held = rolesFor(u, a, seen);
      if (!held.size) return false;
      return need === undefined || allowed(u, need, a, seen);
    };
    if (seen === "game") {
      if (permitted(DEFAULT_APP)) return [DEFAULT_APP];
      for (const d of domains) { const a = DOMAIN_TO_APP[d]; if (permitted(a)) return [a]; }
      return [];
    }
    const apps: AppId[] = [];
    if (permitted(DEFAULT_APP)) apps.push(DEFAULT_APP);
    for (const d of domains) {
      const a = DOMAIN_TO_APP[d];
      if (permitted(a) && !apps.includes(a)) apps.push(a);
    }
    return apps;
  }
  const global = (h: (req: Req, user: StaffUser) => Response | Promise<Response>, need?: readonly StaffRole[], identityCheck = false) => async (req: Req) => {
    const u = await identify(req, identityCheck);
    if (u instanceof Response) return u;
    const seen = mode;
    const route = admitRoute(req, globalRolesFor(u), need, false, seen);
    if (route.decision === "ModeChanged") return modeChanged();
    if (route.phase !== "RouteRunning") return forbidden(`needs ${["admin", ...(need ?? [])].map(r => `${r}@*`).join(" or ")}`);
    const said = req.headers.get(MODE_HEADER);
    if (req.method !== "GET" && said && said !== seen) return modeChanged();
    try { return await h(req, u); } catch (e) { return fail(e); }
  };
  const corporationGame = (handler: Parameters<typeof global>[0], need?: readonly StaffRole[]) =>
    global((req, user) => mode === "game" ? handler(req, user) : json({
      ok: false, code: "corporation_simulation_only", error: "The corporation is available in game mode only.",
    }, 503), need);
  const withAuth = <T extends { env?: EnvInfo }>(x: T): T => (
    x.env
      ? {
          ...x,
          env: {
            ...x.env,
            authRequired: true,
            tileUrl,
            ...(realOnly ? { realOnly: true } : {}),
            ...(devLoopbackMockUrl ? { mockBaseUrl: devLoopbackMockUrl } : {}),
          },
        }
      : x
  );

  async function resolveMockTarget(seen: Mode, app: AppId): Promise<{ url: string; src?: DataSource } | null> {
    if (!realOnly && seen === "game") {
      const src = await source("game", app);
      const url = src.mockBaseUrl ? await src.mockBaseUrl() : null;
      return url ? { url: url.replace(/\/+$/, ""), src } : null;
    }
    if (devLoopbackMockUrl) return { url: devLoopbackMockUrl.replace(/\/+$/, "") };
    return null;
  }

  let cachedManifest: {
    version?: number;
    services: EmulatorManifestEntryView[];
    summary: { total: number; verified: number; unverified: number; stale: number };
  } | null = null;

  async function readManifestSummary(baseUrl: string | null, seen: Mode): Promise<EmulatorManifestResponse> {
    let healthy = false;
    if (baseUrl) {
      try {
        const probe = await fetch(`${baseUrl}/__control/state`, { signal: AbortSignal.timeout(1500) });
        healthy = probe.ok;
      } catch {
        healthy = false;
      }
    }
    try {
      if (!cachedManifest) {
        const raw = JSON.parse(await readFile(MANIFEST_URL, "utf8")) as {
          version?: number;
          entries?: Record<string, unknown>[];
        };
        const entries = Array.isArray(raw.entries) ? raw.entries : [];
        const services: EmulatorManifestEntryView[] = entries
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object" && typeof e.service === "string"))
          .map(e => ({
            service: String(e.service),
            kind: typeof e.kind === "string" ? e.kind : "http",
            provider: typeof e.provider === "string" ? e.provider : "vibestack-custom",
            status: typeof e.status === "string" ? e.status : "unverified",
            ...(typeof e.baseUrlEnv === "string" ? { baseUrlEnv: e.baseUrlEnv } : {}),
            ...(Array.isArray(e.baseUrlEnvs) ? { baseUrlEnvs: e.baseUrlEnvs.map(String) } : {}),
            ...(Array.isArray(e.aliases) ? { aliases: e.aliases.map(String) } : {}),
            ...(Array.isArray(e.files) ? { files: e.files.map(String) } : {}),
            ...(typeof e.notes === "string" ? { notes: e.notes } : {}),
          }));
        let verified = 0;
        let unverified = 0;
        let stale = 0;
        for (const s of services) {
          if (s.status === "verified") verified++;
          else if (s.status === "stale") stale++;
          else unverified++;
        }
        cachedManifest = {
          ...(typeof raw.version === "number" ? { version: raw.version } : {}),
          services,
          summary: { total: services.length, verified, unverified, stale },
        };
      }
      return {
        ok: true,
        ...(cachedManifest.version !== undefined ? { version: cachedManifest.version } : {}),
        baseUrl,
        healthy,
        mode: seen,
        summary: cachedManifest.summary,
        services: cachedManifest.services,
      };
    } catch (err) {
      return {
        ok: false,
        baseUrl,
        healthy,
        mode: seen,
        summary: { total: 0, verified: 0, unverified: 0, stale: 0 },
        services: [],
        error: redactLogError(err),
      };
    }
  }

  const lastRead = new Map<string, number>();
  async function record(u: StaffUser, app: AppId | undefined, e: Omit<AuditEntry, "at" | "actor" | "roles" | "mode" | "app">, m: Mode = mode): Promise<Response | undefined> {
    const at = clock.now();
    const k = staffReadMayDedupe(DEDUPED_READS.has(e.action) && e.ok, e.detail?.revealed === true)
      ? `${u.id}|${e.action}|${app}|${e.targetId}|${m}` : undefined;
    if (k && at - (lastRead.get(k) ?? -Infinity) < READ_AUDIT_DEDUPE_MS) return undefined;
    try {
      await audit.write({ at, actor: u.id, roles: u.roles, mode: m, ...(app ? { app } : {}), ...e });
      if (k) {
        lastRead.set(k, at);
        if (lastRead.size > 5000) for (const [x, t] of lastRead) if (at - t >= READ_AUDIT_DEDUPE_MS) lastRead.delete(x);
      }
      return undefined;
    } catch (err) {
      console.error(`Observatory: audit write failed: ${redactLogError(err)}`);
      return json({ error: "audit log unavailable: request refused" }, 503);
    }
  }
  async function heldStepRefusal(u: StaffUser, app: AppId, readMode: Mode, s: StaffStep, action: string): Promise<Response | undefined> {
    if (staffStepAdmitted(s, app, [...rolesFor(u, app, readMode)], globalRolesFor(u))) return undefined;
    const refused = await record(u, app, { action, ok: false, detail: { refused: "forbidden" } }, readMode);
    return refused ?? forbidden(`${s} needs ${["admin", ...staffStepRoles(s)].join(" or ")} for ${app}`);
  }
  const currentStaff = (u: StaffUser) => {
    const source = stored?.current === false ? { roles } : auth;
    return u.via === "sso" ? staffUser(u.id, ssoGrants(u.id, source), "sso") : u;
  };
  const currentSafety = (u: StaffUser, app: AppId, readMode: Mode): boolean =>
    allowed(currentStaff(u), ["safety"], app, readMode);
  const SAFETY_REPORT_EVENTS: ReadonlySet<string> = new Set(["report_received", "minor_reported"]);
  function revealCurrent(u: StaffUser, app: AppId, readMode: Mode, until = Number.MAX_SAFE_INTEGER): boolean {
    const now = clock.now();
    return staffRevealMayDisclose(readMode === mode, currentSafety(u, app, readMode), u.expiresAt === undefined || u.expiresAt > now, until - now);
  }
  function revealFor(u: StaffUser, app: AppId, memberId: string, readMode = mode): RevealGrant | undefined {
    const key = revealKey(u, app, memberId, readMode), grant = reveals.get(key);
    if (grant && readMode === mode && !revealCurrent(u, app, readMode, grant.until)) {
      reveals.delete(key);
      return;
    }
    return readMode === mode ? grant : undefined;
  }
  async function canSeeMember(u: StaffUser, app: AppId, id: string, readMode = mode): Promise<boolean> {
    const access = staffMemberAccess([...rolesFor(u, app, readMode)], readMode === "real");
    return access === "AnyMember" || (access === "OpenReviewMember" && (await source(readMode, app)).inOpenReview(id));
  }

  interface MemberRead {
    id: string;
    readMode: Mode;
    revision: number;
    grant?: RevealGrant;
  }
  async function startMemberRead(u: StaffUser, app: AppId, id: string, action: "read_member" | "read_timeline" | "read_member_app"): Promise<MemberRead | Response> {
    const readMode = mode, revision = modeRevision;
    if (!(await canSeeMember(u, app, id, readMode))) return forbidden("this role cannot open this member");
    if (revision !== modeRevision) return modeChanged();
    const grant = revealFor(u, app, id, readMode);
    const refused = await record(u, app, { action, targetType: "member", targetId: id, ok: true, ...(grant ? { detail: { revealed: true } } : {}) });
    const read = { id, readMode, revision, grant };
    return refused ?? memberReadRefusal(u, app, read) ?? read;
  }
  function memberReadRefusal(u: StaffUser, app: AppId, read: MemberRead): Response | undefined {
    if (read.revision !== modeRevision) return modeChanged();
    if (read.grant && revealFor(u, app, read.id, read.readMode) !== read.grant) return forbidden("the reveal is no longer active");
  }
  function peopleView(): PeopleView | Response {
    if (mode !== "real") return json({ error: "the cross-app view reads the platform schema: switch to real mode", code: "real_only" }, 409);
    if (!pUrl) return json({ error: "no platform database configured (OBSERVATORY_PLATFORM_DATABASE_URL)", code: "not_configured" }, 503);
    people ??= new PeopleView(pUrl);
    return people;
  }

  const gatheringRoute = (action: GatheringRequest["action"]) => guard(async (req, user, app) => {
    const realNetworkAdmin = monthlyGatheringConsoleAllowed(mode === "real", app === "ntwrk", allowed(user, ["admin"], app, mode), true);
    if (!realNetworkAdmin) return forbidden("monthly gatherings need a Network administrator in real mode");
    const revision = modeRevision;
    const network = await source("real", app);
    if (!(network instanceof RealSource) || !network.gatheringServiceAvailable) return json({ ok: false, error: "gatherings_unavailable" }, 503);

    const id = action === "review" ? req.params.id : undefined;
    if (action === "review" && (!id || !gatheringId.test(id))) return json({ ok: false, error: "invalid_request" }, 400);
    let request: GatheringRequest = { action: "list" };
    if (action !== "list") {
      try {
        const raw = await readCappedText(req, 2048);
        if (raw === "too_large") return json({ ok: false, error: "invalid_request" }, 413);
        const body: unknown = JSON.parse(raw);
        request = action === "review" && id ? { action, id, body } : { action: "draft", body };
      } catch { return json({ ok: false, error: "invalid_request" }, 400); }
    }
    const audit = { action: action === "list" ? "read_monthly_gatherings" : action === "draft" ? "create_monthly_gathering" : "review_monthly_gathering",
      ...(id ? { targetId: id } : {}) };
    const refusal = await record(user, app, { ...audit, ok: true, ...(action !== "list" ? { detail: { phase: "requested" } } : {}) });
    if (refusal) return refusal;
    if (revision !== modeRevision) return modeChanged();
    const answer = await network.monthlyGatherings(user.id, request);
    if (!answer) return json({ ok: false, error: "gatherings_unavailable" }, 503);
    if (action === "list" && revision !== modeRevision) return modeChanged();
    if (action !== "list") await record(user, app, { ...audit, ok: answer.body.ok, detail: { phase: "result" } });
    return json(answer.body, answer.status);
  }, ["admin"]);

  const reviewPreviewRoute = (kind: "plan" | "probes") => guard(async (req, u, app) => {
    const readRevision = modeRevision;
    if (mode !== "real") return json({ ok: false, error: "real_only" }, 404);
    let id: string;
    try { id = decodeURIComponent(req.params.id!); } catch { return json({ ok: false, error: "invalid_review" }, 400); }
    const seen = new URL(req.url).searchParams.get("revision");
    const revision = seen !== null && /^\d+$/.test(seen) ? Number(seen) : NaN;
    if (!id || id.length > 200 || !Number.isSafeInteger(revision)) return json({ ok: false, error: "invalid_review" }, 400);
    const no = await record(u, app, { action: kind === "plan" ? "read_review_plan" : "read_review_probes", targetType: "opportunity", targetId: id, ok: true, detail: { revision } });
    if (no) return no;
    const src = await source("real", app);
    if (readRevision !== modeRevision) return modeChanged();
    if (!(src instanceof RealSource)) return json({ ok: false, error: "preview_unavailable" }, 503);
    try {
      const pending = kind === "plan" ? src.reviewPlanPreview(u.id, id, revision) : src.reviewProbePreview(u.id, id, revision);
      if (!pending) return json({ ok: false, error: "preview_unavailable" }, 503);
      const preview = await pending;
      if (readRevision !== modeRevision) return modeChanged();
      return preview ? json({ ok: true, preview }) : json({ ok: false, error: "preview_unavailable" }, 404);
    } catch (e) {
      if (isTimeout(e) || e instanceof PreviewUnavailableError || e instanceof ServiceUnreachableError) return json({ ok: false, error: "preview_unavailable" }, 503);
      return fail(e);
    }
  }, ["reviewer", "safety"]);

  await source(mode, DEFAULT_APP);
  server = await serveHttp<WsData>({
    port: opts.port ?? 4747,
    hostname,
    development,
    maxRequestBodySize: MAX_API_BODY_BYTES,
    routes: {
      ...webRoutes,
      "/api/tiles/:z/:x/:y": (req: Req) => {
        const site = siteCheck(req);
        if (site) return site;
        const zRaw = req.params.z ?? "";
        const xRaw = req.params.x ?? "";
        const ySeg = req.params.y ?? "";
        if (!/^\d+$/.test(zRaw) || !/^\d+$/.test(xRaw) || !/^\d+\.svg$/i.test(ySeg)) {
          return json({ ok: false, error: "invalid tile coordinates" }, 400);
        }
        const z = Number(zRaw);
        const x = Number(xRaw);
        const y = Number(ySeg.slice(0, -4));
        const maxCoord = 2 ** z;
        if (z < 0 || z > 22 || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x >= maxCoord || y >= maxCoord) {
          return json({ ok: false, error: "tile coordinates out of range" }, 400);
        }
        return new Response(renderOfflineMapTile(z, x, y), {
          headers: {
            ...SECURITY_HEADERS,
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "public, max-age=86400",
          },
        });
      },
      "/healthz": () => new Response(JSON.stringify({ ok: true }), { headers: { ...SECURITY_HEADERS, "content-type": "application/json" } }),
      "/api/health": global(() => json({ ok: true, mode })),
      "/api/me": global((_r, u) => json({ ...u, secondFactor: u.secondFactor === true, realOnly, apps: appsFor(u, mode), domains: domainsFor(u, mode), crossApp: canCrossApp(u), appInfo: consoleApps(sla) }), undefined, true),
      "/api/apps/health": global(async (_r, u) => {
        const out: AppHealth[] = [];
        for (const app of appsFor(u, mode)) {
          const s = mode === "game" ? sources.get(key("game", app)) : await source("real", app).catch(() => undefined);
          if (!s) { out.push({ app, available: false, error: "world not started: open this app to start it", members: 0, reviewBacklog: 0, slaMisses: 0, slaHours: sla[app], sendFailures: 0, matching: "off" }); continue; }
          out.push(appHealth(app, s.state(), sla[app]));
        }
        return json({ mode, apps: out });
      }),
      "/api/corporation/overview": {
        GET: corporationGame(async (_req, u) => {
          const no = await record(u, undefined, { action: "read_corporation_overview", targetType: "corporation", ok: true });
          if (no) return no;
          return json(corpRuntime.buildOverview(mode));
        }, ["analyst", "safety"]),
      },
      "/api/corporation/cycle": {
        POST: corporationGame(async (req, u) => {
          const parsed = await readJsonBody<CorporationCycleOptions>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          if (b.activeMau !== undefined && (typeof b.activeMau !== "number" || !Number.isSafeInteger(b.activeMau) || b.activeMau < 0)) {
            return json({ ok: false, code: "INVALID_MAU", error: "activeMau must be a non-negative safe integer" }, 400);
          }
          if (b.baseRevenueCents !== undefined && (typeof b.baseRevenueCents !== "number" || !Number.isSafeInteger(b.baseRevenueCents) || b.baseRevenueCents < 0)) {
            return json({ ok: false, code: "INVALID_REVENUE", error: "baseRevenueCents must be a non-negative safe integer" }, 400);
          }
          if (b.infraCostCents !== undefined && (typeof b.infraCostCents !== "number" || !Number.isSafeInteger(b.infraCostCents) || b.infraCostCents < 0)) {
            return json({ ok: false, code: "INVALID_COST", error: "infraCostCents must be a non-negative safe integer" }, 400);
          }
          const no = await record(u, undefined, {
            action: "corporation_cycle",
            targetType: "corporation",
            ok: true,
            detail: { phase: "requested", ...(b.city ? { city: b.city } : {}), ...(b.activeMau !== undefined ? { activeMau: Math.trunc(b.activeMau) } : {}) },
          });
          if (no) return no;
          const day = await corpRuntime.advanceDay(b);
          await record(u, undefined, {
            action: "corporation_cycle",
            targetType: "corporation",
            targetId: day.dayId,
            ok: true,
            detail: { phase: "result", dayKey: day.dayKey, activeMau: day.activeMau, treasuryCashCents: day.treasuryCashCents, generalInferenceRoute: day.generalInferenceRoute },
          });
          return json({ ok: true, day, overview: corpRuntime.buildOverview(mode) });
        }, []),
      },
      "/api/corporation/evolution/signoff": {
        POST: corporationGame(async (req, u) => {
          const parsed = await readJsonBody<{
            proposalId?: string;
            decision?: string;
            reason?: string;
            reviewer?: string;
            reviewerAge?: number;
            reviewerBirthDate?: string;
            reviewerAgeEvidence?: AgeEvidence;
            coApprover?: string;
            coApproverAge?: number;
            coApproverBirthDate?: string;
            coApproverAgeEvidence?: AgeEvidence;
          }>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const proposalId = typeof b.proposalId === "string" ? b.proposalId.trim() : "";
          const decision = b.decision === "approve" || b.decision === "reject" ? b.decision : null;
          const reason = typeof b.reason === "string" ? b.reason.trim() : "";
          const reviewer = typeof b.reviewer === "string" && b.reviewer.trim() ? b.reviewer.trim() : u.id;
          if (!proposalId) {
            await record(u, undefined, { action: "corporation_evolution_signoff", targetType: "corporation", ok: false, detail: { code: "PROPOSAL_ID_REQUIRED" } });
            return json({ ok: false, code: "PROPOSAL_ID_REQUIRED", error: "proposalId is required" }, 400);
          }
          if (!decision) {
            await record(u, undefined, { action: "corporation_evolution_signoff", targetType: "corporation", targetId: proposalId, ok: false, detail: { code: "INVALID_DECISION" } });
            return json({ ok: false, code: "INVALID_DECISION", error: "decision must be 'approve' or 'reject'" }, 400);
          }
          if (reason.length < PERSON_REASON_MIN) {
            await record(u, undefined, { action: "corporation_evolution_signoff", targetType: "corporation", targetId: proposalId, ok: false, detail: { code: "REASON_REQUIRED" } });
            return json({ ok: false, code: "REASON_REQUIRED", error: `reason must be at least ${PERSON_REASON_MIN} characters` }, 400);
          }
          const no = await record(u, undefined, {
            action: "corporation_evolution_signoff",
            targetType: "corporation",
            targetId: proposalId,
            reason,
            ok: true,
            detail: { phase: "requested", decision, reviewer },
          });
          if (no) return no;
          const reviewerAgeEvidence: AgeEvidence | undefined =
            b.reviewerAgeEvidence || b.reviewerAge !== undefined || b.reviewerBirthDate !== undefined
              ? {
                  ...b.reviewerAgeEvidence,
                  personId: b.reviewerAgeEvidence?.personId ?? reviewer,
                  ...(b.reviewerAge !== undefined ? { statedAge: b.reviewerAge } : {}),
                  ...(b.reviewerBirthDate !== undefined ? { birthDate: b.reviewerBirthDate } : {}),
                }
              : undefined;
          const coApprover = typeof b.coApprover === "string" && b.coApprover.trim() ? b.coApprover.trim() : undefined;
          const coApproverAgeEvidence: AgeEvidence | undefined =
            coApprover && (b.coApproverAgeEvidence || b.coApproverAge !== undefined || b.coApproverBirthDate !== undefined)
              ? {
                  ...b.coApproverAgeEvidence,
                  personId: b.coApproverAgeEvidence?.personId ?? coApprover,
                  ...(b.coApproverAge !== undefined ? { statedAge: b.coApproverAge } : {}),
                  ...(b.coApproverBirthDate !== undefined ? { birthDate: b.coApproverBirthDate } : {}),
                }
              : undefined;
          const result = corpRuntime.signoffEvolution({
            proposalId,
            decision,
            reason,
            reviewer,
            reviewerAgeEvidence,
            coApprover,
            coApproverAgeEvidence,
          });
          if (!result.ok) {
            await record(u, undefined, {
              action: "corporation_evolution_signoff",
              targetType: "corporation",
              targetId: proposalId,
              reason,
              ok: false,
              detail: { phase: "result", decision, code: result.code },
            });
            return json({ ok: false, code: result.code, error: result.reason, overview: corpRuntime.buildOverview(mode) }, result.status);
          }
          await record(u, undefined, {
            action: "corporation_evolution_signoff",
            targetType: "corporation",
            targetId: proposalId,
            reason,
            ok: true,
            detail: { phase: "result", decision: result.decision, reviewer, proposalPhase: result.proposal.state.phase },
          });
          return json({ ok: true, decision: result.decision, record: result.record, proposal: result.proposal, overview: corpRuntime.buildOverview(mode) });
        }, []),
      },
      "/api/corporation/flywheel/shred": {
        POST: corporationGame(async (req, u) => {
          const parsed = await readJsonBody<{
            memberId?: string;
            keyId?: string;
            reason?: string;
            ageEvidence?: AgeEvidence;
          }>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const memberId = typeof b.memberId === "string" ? b.memberId.trim() : "";
          const keyId = typeof b.keyId === "string" ? b.keyId.trim() : "";
          const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim() : "gdpr_key_erasure_shred";
          const targetId = memberId || keyId || undefined;
          if (
            !targetId ||
            (b.memberId !== undefined && !memberId) ||
            (b.keyId !== undefined && !keyId) ||
            (b.ageEvidence !== undefined && (!b.ageEvidence || typeof b.ageEvidence !== "object" || Array.isArray(b.ageEvidence)))
          ) {
            await record(u, undefined, { action: "corporation_flywheel_shred", targetType: "corporation", ok: false, detail: { code: "MEMBER_OR_KEY_REQUIRED" } });
            return json({ ok: false, code: "MEMBER_OR_KEY_REQUIRED", error: "memberId or keyId is required" }, 400);
          }
          const no = await record(u, undefined, {
            action: "corporation_flywheel_shred",
            targetType: "corporation",
            targetId,
            reason,
            ok: true,
            detail: { phase: "requested", memberId: memberId || undefined, keyId: keyId || undefined },
          });
          if (no) return no;
          const result = await corpRuntime.shredFlywheelMember({
            memberId: memberId || undefined,
            keyId: keyId || undefined,
            ageEvidence: b.ageEvidence,
          });
          if (!result.ok) {
            await record(u, undefined, {
              action: "corporation_flywheel_shred",
              targetType: "corporation",
              targetId,
              reason,
              ok: false,
              detail: { phase: "result", code: result.code },
            });
            return json({ ok: false, code: result.code, error: result.reason, overview: corpRuntime.buildOverview(mode) }, result.status);
          }
          await record(u, undefined, {
            action: "corporation_flywheel_shred",
            targetType: "corporation",
            targetId: result.memberId,
            reason,
            ok: true,
            detail: { phase: "result", keyId: result.keyId, purgedRecords: result.purgedRecords },
          });
          return json({
            ok: true,
            memberId: result.memberId,
            keyId: result.keyId,
            purgedRecords: result.purgedRecords,
            shreddedAtMs: result.shreddedAtMs,
            overview: corpRuntime.buildOverview(mode),
          });
        }, ["safety"]),
      },
      "/api/corporation/treasury/vote": {
        POST: corporationGame(async (req, u) => {
          const parsed = await readJsonBody<{
            proposalId?: string;
            voterId?: string;
            voterAge?: number;
            birthDate?: string;
            ageEvidence?: AgeEvidence;
            tenureDays?: number;
            hasVerifiedIrlOrWork?: boolean;
            delegatedVoteBps?: number;
            choice?: string;
          }>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const proposalId = typeof b.proposalId === "string" ? b.proposalId.trim() : "";
          const voterId = typeof b.voterId === "string" ? b.voterId.trim() : "";
          const choice = b.choice === "for" || b.choice === "against" || b.choice === "abstain" ? b.choice : null;
          if (!proposalId || !voterId || !choice) {
            await record(u, undefined, { action: "corporation_treasury_vote", targetType: "corporation", targetId: voterId || proposalId || undefined, ok: false, detail: { code: "INVALID_BALLOT" } });
            return json({ ok: false, code: "INVALID_BALLOT", error: "proposalId, voterId, and choice ('for' | 'against' | 'abstain') are required" }, 400);
          }
          if (typeof b.voterAge !== "number" || !Number.isSafeInteger(b.voterAge)) {
            await record(u, undefined, { action: "corporation_treasury_vote", targetType: "corporation", targetId: voterId, ok: false, detail: { code: "INVALID_VOTER_AGE" } });
            return json({ ok: false, code: "INVALID_VOTER_AGE", error: "voterAge must be a finite number" }, 400);
          }
          if (typeof b.tenureDays !== "number" || !Number.isSafeInteger(b.tenureDays)) {
            await record(u, undefined, { action: "corporation_treasury_vote", targetType: "corporation", targetId: voterId, ok: false, detail: { code: "INVALID_TENURE" } });
            return json({ ok: false, code: "INVALID_TENURE", error: "tenureDays must be a finite number" }, 400);
          }
          if (typeof b.delegatedVoteBps !== "number" || !Number.isSafeInteger(b.delegatedVoteBps)) {
            await record(u, undefined, { action: "corporation_treasury_vote", targetType: "corporation", targetId: voterId, ok: false, detail: { code: "INVALID_VOTE_BPS" } });
            return json({ ok: false, code: "INVALID_VOTE_BPS", error: "delegatedVoteBps must be a finite number" }, 400);
          }
          const no = await record(u, undefined, {
            action: "corporation_treasury_vote",
            targetType: "corporation",
            targetId: `${proposalId}:${voterId}`,
            ok: true,
            detail: { phase: "requested", proposalId, voterId, choice, delegatedVoteBps: Math.trunc(b.delegatedVoteBps) },
          });
          if (no) return no;
          const ageEvidence: AgeEvidence | undefined =
            b.ageEvidence || b.birthDate
              ? {
                  ...b.ageEvidence,
                  personId: b.ageEvidence?.personId ?? voterId,
                  ...(b.birthDate ? { birthDate: b.birthDate } : {}),
                }
              : undefined;
          const result = await corpRuntime.castTreasuryVote({
            proposalId,
            voterId,
            voterAge: b.voterAge,
            ageEvidence,
            tenureDays: b.tenureDays,
            hasVerifiedIrlOrWork: b.hasVerifiedIrlOrWork === true,
            delegatedVoteBps: b.delegatedVoteBps,
            choice,
          });
          if (!result.ok) {
            await record(u, undefined, {
              action: "corporation_treasury_vote",
              targetType: "corporation",
              targetId: `${proposalId}:${voterId}`,
              ok: false,
              detail: { phase: "result", code: result.code },
            });
            return json({ ok: false, code: result.code, error: result.reason, overview: corpRuntime.buildOverview(mode) }, 400);
          }
          await record(u, undefined, {
            action: "corporation_treasury_vote",
            targetType: "corporation",
            targetId: result.vote.voteId,
            ok: true,
            detail: { phase: "result", proposalId, voterId, choice: result.vote.choice, delegatedVoteBps: result.vote.delegatedVoteBps },
          });
          return json({ ok: true, vote: result.vote, overview: corpRuntime.buildOverview(mode) });
        }, ["analyst", "safety"]),
      },
      "/api/corporation/hiring/info": {
        GET: global(async (req, u) => {
          const no = await record(u, undefined, { action: "read_ntwrk_work_info", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "GET",
            path: "/api/corporation/hiring/info",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, ["analyst", "safety"]),
      },
      "/api/corporation/hiring/roles": {
        GET: global(async (req, u) => {
          const no = await record(u, undefined, { action: "read_ntwrk_work_roles", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "GET",
            path: "/api/corporation/hiring/roles",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, ["analyst", "safety"]),
      },
      "/api/corporation/hiring/employers/intake": {
        POST: global(async (req, u) => {
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const no = await record(u, undefined, { action: "ntwrk_work_employer_intake", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "POST",
            path: "/api/corporation/hiring/employers/intake",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
            body: parsed.body,
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, []),
      },
      "/api/corporation/hiring/employers/billing": {
        POST: global(async (req, u) => {
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const no = await record(u, undefined, { action: "ntwrk_work_employer_billing", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "POST",
            path: "/api/corporation/hiring/employers/billing",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
            body: parsed.body,
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, []),
      },
      "/api/corporation/hiring/candidates/notice": {
        POST: global(async (req, u) => {
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const no = await record(u, undefined, { action: "ntwrk_work_candidate_notice", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "POST",
            path: "/api/corporation/hiring/candidates/notice",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
            body: parsed.body,
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, []),
      },
      "/api/corporation/hiring/candidates/opt-out": {
        POST: global(async (req, u) => {
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const no = await record(u, undefined, { action: "ntwrk_work_candidate_opt_out", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "POST",
            path: "/api/corporation/hiring/candidates/opt-out",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
            body: parsed.body,
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, []),
      },
      "/api/corporation/hiring/compliance/ll144-audit": {
        GET: global(async (req, u) => {
          const no = await record(u, undefined, { action: "read_ntwrk_work_ll144_audit", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "GET",
            path: "/api/corporation/hiring/compliance/ll144-audit",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, ["analyst", "safety"]),
        POST: global(async (req, u) => {
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const no = await record(u, undefined, { action: "record_ntwrk_work_ll144_audit", targetType: "corporation", ok: true });
          if (no) return no;
          const res = await corpRuntime.handleHiringPortalRequest({
            method: "POST",
            path: "/api/corporation/hiring/compliance/ll144-audit",
            headers: {
              origin: req.headers.get("origin") ?? undefined,
              "x-sender-domain": req.headers.get("x-sender-domain") ?? undefined,
            },
            body: parsed.body,
          });
          return json(res?.body ?? { ok: false }, res?.status ?? 500);
        }, []),
      },
      "/api/levels": global(async () => {
        if (realOnly) return json([]);
        const [{ SCENARIOS }, { UNIFIED_SCENARIOS }] = await Promise.all([
          import("@thenetwork/network/harness"),
          import("@thenetwork/sim"),
        ]);
        return json([
          ...SCENARIOS.map(x => ({ id: x.id, title: x.title, description: x.description, days: x.days, kind: "scenario" as const })),
          ...UNIFIED_SCENARIOS.map(x => ({
            id: x.id, title: x.title, description: x.description, days: x.days, kind: "unified" as const,
            cities: [...x.cities], defaultSpeed: x.defaultSpeed, defaultResponseMode: x.defaultResponseMode,
          })),
        ]);
      }),
      "/api/mode": {
        GET: global(() => json({ mode, realOnly, realConfigured: !!(opts.real?.url ?? process.env.NETWORK_DATABASE_URL ?? process.env.DATABASE_URL) })),
        POST: global(async (req, u) => {
          const parsed = await readJsonBody<{ mode?: Mode }>(req, {});
          if (parsed instanceof Response) return parsed;
          const body = parsed.body;
          if (body.mode === "game" && realOnly) return json({ ok: false, error: "game mode is off on this server (OBSERVATORY_REAL_ONLY=1)", code: "real_only" }, 403);
          if (body.mode !== "game" && body.mode !== "real") return json({ ok: false, error: `unknown mode ${body.mode}` }, 400);
          const no = await record(u, undefined, { action: "mode", targetType: "mode", targetId: body.mode, ok: true });
          if (no) return no;
          try { await setMode(body.mode); } catch (e) { return json({ ok: false, error: (e as Error).message }, 400); }
          return json({ ok: true, mode });
        }, []),
      },
      "/api/state": domainGuard(async (_r, u, app, seen, domains) => {
        if (!domains) {
          const truth = truthFor(u, app);
          return json(withAuth(shapeState((await source(seen, app)).state({ truth }), viewClass(rolesFor(u, app, seen)), truth)));
        }
        const explicit = explicitAppParam(_r);
        const apps = explicit && explicit !== DEFAULT_APP ? [app] : unifiedAppsForDomains(u, seen, domains);
        const shaped = await Promise.all(apps.map(async a => {
          const truth = truthFor(u, a);
          const s = (await source(seen, a)).state({ truth });
          return { app: a, state: shapeState(s, viewClass(rolesFor(u, a, seen)), truth) };
        }));
        const base = shaped.length === 1 ? shaped[0]!.state : mergeStates(shaped);
        return json(withAuth(filterStateByDomains(base, domains)));
      }),
      "/api/cities": domainGuard(async (req, u, app, seen, domains) => {
        if (!domains) {
          const src = await source(seen, app);
          const cities = src.loadCities ? await src.loadCities() : [];
          return json({ cities });
        }
        const explicit = explicitAppParam(req);
        const apps = explicit && explicit !== DEFAULT_APP ? [app] : unifiedAppsForDomains(u, seen, domains);
        const sourcesList = await Promise.all(apps.map(a => source(seen, a)));
        const baseCities: ObsCitySummary[] = sourcesList[0]?.loadCities ? await sourcesList[0].loadCities() : [];
        const shaped = sourcesList.map((src, i) => ({ app: apps[i]!, state: src.state() }));
        const filtered = filterStateByDomains(shaped.length === 1 ? shaped[0]!.state : mergeStates(shaped), domains);
        const memberCounts = new Map<string, number>(), oppCounts = new Map<string, number>();
        for (const m of filtered.members) if (!m.declined) memberCounts.set(m.city, (memberCounts.get(m.city) ?? 0) + 1);
        for (const o of filtered.opportunities) if (o.source !== "shadow") oppCounts.set(o.city, (oppCounts.get(o.city) ?? 0) + 1);
        return json({ cities: baseCities.map(c => ({ ...c, memberCount: memberCounts.get(c.id) ?? 0, opportunityCount: oppCounts.get(c.id) ?? 0 })) });
      }),
      "/api/venues": guard(async (req, _u, app, seen) => {
        const revision = modeRevision;
        const rawCity = new URL(req.url).searchParams.get("city")?.trim().toLowerCase() ?? "";
        let city: City | undefined;
        if (rawCity && rawCity !== "all") {
          if (!isCity(rawCity)) return json({ error: `unknown city "${rawCity}" (one of ${CITY_IDS.join(", ")})`, code: "unknown_city" }, 400);
          city = rawCity;
        }
        const src = await source(seen, app);
        if (revision !== modeRevision) return modeChanged();
        const venues = src.loadVenues ? await src.loadVenues(city) : [];
        return revision === modeRevision ? json({ city: city ?? "all", venues }) : modeChanged();
      }),
      "/api/ws-ticket": {
        POST: guard((_r, u, app) => {
          const now = clock.now();
          for (const [t, x] of tickets) if (x.until <= now) tickets.delete(t);
          const ticket = randomBytes(24).toString("base64url");
          tickets.set(ticket, { user: u, app, until: now + WS_TICKET_MS });
          return json({ ticket, expiresInMs: WS_TICKET_MS });
        }),
      },
      "/api/member/:id": guard(async (req, u, app) => {
        const historyBefore = historyQuery(req.url);
        if (historyBefore === null) return json({ error: "invalid history cursor" }, 400);
        const memberId = decodeParam(req.params.id, "member id");
        if (memberId instanceof Response) return memberId;
        const read = await startMemberRead(u, app, memberId, "read_member");
        if (read instanceof Response) return read;
        const { id, readMode, grant } = read;
        const d = await (await source(readMode, app)).member(id, { reveal: !!grant, truth: truthFor(u, app), historyBefore });
        if (!d) return json({ error: "not found" }, 404);
        d.facets = memberFacets(app, d.facets, !!grant);
        if (readMode !== "real" || !currentSafety(u, app, readMode)) delete d.ageCheck;
        if (grant) d.revealed = { until: grant.until };
        if (currentSafety(u, app, readMode)) {
          const rows = await audit.list({ targetType: "member", targetId: id, limit: 50, actions: ["read_member", "read_timeline", "reveal"], apps: [app] }).catch(() => []);
          if (currentSafety(u, app, readMode)) d.staffAccess = rows.map(r => ({ actor: r.actor, at: r.at, action: r.action }));
        }
        return memberReadRefusal(u, app, read) ?? json(d);
      }),
      "/api/member/:id/timeline": guard(async (req, u, app) => {
        const historyBefore = historyQuery(req.url);
        if (historyBefore === null) return json({ error: "invalid history cursor" }, 400);
        const memberId = decodeParam(req.params.id, "member id");
        if (memberId instanceof Response) return memberId;
        const read = await startMemberRead(u, app, memberId, "read_timeline");
        if (read instanceof Response) return read;
        const { id, readMode, grant } = read;
        const full = await (await source(readMode, app)).timeline(id, { reveal: !!grant, historyBefore });
        if (!full) return json({ error: "not found" }, 404);
        const t = currentSafety(u, app, readMode) ? full : { ...full, entries: full.entries.filter(e => e.kind !== "event" || !SAFETY_REPORT_EVENTS.has(e.event.type)) };
        return memberReadRefusal(u, app, read) ?? json(grant ? { ...t, revealed: { until: grant.until } } : t);
      }),
      "/api/member/:id/app": guard(async (req, u, app) => {
        const memberId = decodeParam(req.params.id, "member id");
        if (memberId instanceof Response) return memberId;
        const read = await startMemberRead(u, app, memberId, "read_member_app");
        if (read instanceof Response) return read;
        const { id, readMode, grant } = read;
        const d = await (await source(readMode, app)).member(id, { reveal: true });
        if (!d) return json({ error: "not found" }, 404);
        return memberReadRefusal(u, app, read) ?? json(appProfile(app, d, { revealed: !!grant }));
      }),
      "/api/member/:id/photos": {
        POST: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          const id = decodeParam(req.params.id, "member id");
          if (id instanceof Response) return id;
          const parsed = await readJsonBody<{ reason?: string }>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const reason = String(b.reason ?? "").trim();
          if (app !== "slop" && app !== "ntwrk") return json({ ok: false, error: "photos are only available for dating members", code: "no_photos" }, 404);
          if (reason.length < PERSON_REASON_MIN) return json({ ok: false, error: `a reason (at least ${PERSON_REASON_MIN} characters) is required`, code: "reason_required" }, 400);
          if (revision !== modeRevision) return modeChanged();
          const src = await source(seen, app);
          const d = await src.member(id, { reveal: true });
          if (!d) return json({ ok: false, error: "not found" }, 404);
          if (app === "ntwrk" && !hasDatingData(d)) return json({ ok: false, error: "photos are only available for dating members", code: "no_photos" }, 404);
          const why = photosAllowed(d);
          if (why !== "ok") {
            const no = await record(u, app, { action: "read_photos", targetType: "member", targetId: id, reason, ok: false, detail: { refused: why } });
            if (no) return no;
            return json({ ok: false, error: why === "never_minor" ? "photos are never shown for members under 18" : "photos need a verified age (18+)", code: why }, 403);
          }
          const no = await record(u, app, { action: "read_photos", targetType: "member", targetId: id, reason, ok: true });
          if (no) return no;
          if (revision !== modeRevision) return modeChanged();
          const r = src.photos ? await src.photos(id, u.id, reason) : { ok: true as const, photos: [] };
          return json(r, r.ok ? 200 : 409);
        }, ["safety"]),
      },
      "/api/opportunity/:id": guard(async (req, u, app, seen) => {
        const revision = modeRevision;
        const historyBefore = historyQuery(req.url);
        if (historyBefore === null) return json({ error: "invalid history cursor" }, 400);
        const id = decodeParam(req.params.id, "opportunity id");
        if (id instanceof Response) return id;
        const no = await record(u, app, { action: "read_opportunity", targetType: "opportunity", targetId: id, ok: true }, seen);
        if (no) return no;
        if (revision !== modeRevision) return modeChanged();
        const full = await (await source(seen, app)).opportunity(id, { truth: truthFor(u, app), historyBefore });
        if (revision !== modeRevision) return modeChanged();
        if (!full) return json({ error: "not found" }, 404);
        const d = currentSafety(u, app, seen) ? full : { ...full, events: full.events.filter(e => !SAFETY_REPORT_EVENTS.has(e.type)) };
        // An analyst sees the opportunity's shape, never the people in it or the texts written to them.
        if (viewClass(rolesFor(u, app, seen)) === "counts") return json({
          ...d, opportunity: countsOpp(d.opportunity), members: d.members.map(countsMember), messages: [],
          events: d.events.map(e => ({ t: e.t, type: e.type, text: e.type })),
          historyBefore: d.historyBefore?.events ? { events: d.historyBefore.events } : undefined,
        });
        // What a member wrote only for staff who may open that member (4.1); others get its length.
        const may = new Map<string, boolean>();
        for (const m of d.messages) {
          if (m.direction !== "inbound" || m.system || m.body === HIDDEN_MESSAGE) continue;
          if (!may.has(m.memberId)) may.set(m.memberId, await canSeeMember(u, app, m.memberId, seen));
          if (!may.get(m.memberId)) { m.hiddenLength = m.body.length; m.body = HIDDEN_MESSAGE; }
        }
        return revision === modeRevision ? json(d) : modeChanged();
      }),
      "/api/review/:id/plan": { GET: reviewPreviewRoute("plan") },
      "/api/review/:id/probes": { GET: reviewPreviewRoute("probes") },
      "/api/reveal": {
        GET: domainGuard((req, u, app, seen, domains) => {
          const explicit = explicitAppParam(req);
          const apps = !domains || (explicit && explicit !== DEFAULT_APP) ? [app] : unifiedAppsForDomains(u, seen, domains);
          const grants: RevealGrant[] = [];
          const seenIds = new Set<string>();
          for (const a of apps) {
            const prefix = `${u.id}|${seen}|${a}|`;
            for (const [key, grant] of reveals.entries()) {
              if (key.startsWith(prefix) && revealFor(u, a, grant.memberId, seen) === grant && !seenIds.has(grant.memberId)) {
                seenIds.add(grant.memberId);
                grants.push(grant);
              }
            }
          }
          return json(grants);
        }),
        POST: guard(async (req, u, app) => {
          const readMode = mode, revision = modeRevision;
          const parsed = await readJsonBody<{ memberId?: string; reason?: string; minutes?: number }>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const memberId = String(b.memberId ?? ""), reason = String(b.reason ?? "").trim();
          if (!memberId || reason.length < 5) return json({ ok: false, error: "a member and a reason (at least 5 characters) are required" }, 400);
          const key = revealKey(u, app, memberId, readMode);
          const request = Symbol();
          pendingReveals.set(key, request);
          try {
            const s = await source(readMode, app);
            if (revision !== modeRevision) return modeChanged();
            if (!s.state().members.some(m => m.id === memberId)) {
              const no = await record(u, app, { action: "reveal", targetType: "member", targetId: memberId, reason, ok: false, detail: { refused: "unknown_member" } });
              if (no) return no;
              return json({ ok: false, error: "unknown member" }, 404);
            }
            const minutes = b.minutes === undefined ? REVEAL_MAX_MINUTES : typeof b.minutes === "number" && Number.isInteger(b.minutes) ? b.minutes : 0;
            if (!staffRevealMinutesAccepted(minutes)) {
              const no = await record(u, app, { action: "reveal", targetType: "member", targetId: memberId, reason, ok: false, detail: { refused: "bad_minutes" } });
              if (no) return no;
              return json({ ok: false, error: "a reveal lasts 5, 10 or 15 minutes", code: "bad_minutes" }, 400);
            }
            const at = clock.now(), grant: RevealGrant = { memberId, reason, at, until: Math.min(at + minutes * 60_000, u.expiresAt ?? Infinity) };
            const no = await record(u, app, { action: "reveal", targetType: "member", targetId: memberId, reason, ok: true, detail: { minutes } });
            if (no) return no;
            if (revision !== modeRevision) return modeChanged();
            if (pendingReveals.get(key) !== request || !revealCurrent(u, app, readMode, grant.until)) return forbidden("the reveal is no longer active");
            const now = clock.now();
            for (const [k, v] of reveals) if (v.until <= now) reveals.delete(k);
            reveals.set(key, grant);
            return json({ ok: true, ...grant });
          } finally {
            if (pendingReveals.get(key) === request) pendingReveals.delete(key);
          }
        }, ["safety"]),
        DELETE: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          const memberId = new URL(req.url).searchParams.get("memberId") ?? "";
          if (!memberId) return json({ ok: false, error: "memberId is required" }, 400);
          if (revision !== modeRevision) return modeChanged();
          const key = revealKey(u, app, memberId, seen);
          const pending = pendingReveals.delete(key);
          const had = reveals.delete(key) || pending;
          const no = await record(u, app, { action: "reveal_revoke", targetType: "member", targetId: memberId, ok: had }, seen);
          if (no) return no;
          return json({ ok: had }, had ? 200 : 404);
        }, ["safety"]),
      },
      "/api/control": {
        POST: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          const parsed = await readJsonBody<ControlCommand | null>(req, null);
          if (parsed instanceof Response) return parsed;
          let cmd = parsed.body;
          if (!cmd || typeof cmd.type !== "string") return json({ ok: false, error: "bad command" }, 400);
          const baseNeed = Object.hasOwn(CONTROL_ROLES, cmd.type) ? CONTROL_ROLES[cmd.type] : undefined;
          if (!baseNeed) return json({ ok: false, error: "unknown command" }, 400);
          const need: readonly StaffRole[] = cmd.type === "teen_stop" && !cmd.stop ? [] : baseNeed;
          const target = "oppId" in cmd ? { targetType: "opportunity" as const, targetId: cmd.oppId } : "memberId" in cmd ? { targetType: "member" as const, targetId: cmd.memberId } : cmd.type === "matching" ? { targetType: "config" as const, targetId: cmd.type } : {};
          const detail = auditDetail(cmd);
          if (!allowed(u, need, app, seen)) {
            await record(u, app, { action: cmd.type, ...target, ok: false, detail: { ...detail, refused: "forbidden" } }, seen);
            return forbidden(`${cmd.type} needs ${["admin", ...need].join(" or ")} for ${app}`);
          }
          if (realOnly && GAME_ONLY.has(cmd.type)) return json({ ok: false, error: `${cmd.type} is off on this server (OBSERVATORY_REAL_ONLY=1)`, code: "real_only" }, 403);
          if (cmd.type === "reset" && cmd.judge !== undefined && cmd.judge !== "stand-in" && cmd.judge !== "hold-every-item") {
            return json({ ok: false, error: "judge must be stand-in or hold-every-item", code: "invalid_judge" }, 400);
          }
          if (cmd.type === "review" && cmd.reason) {
            const r = toNetworkReason(app, cmd.reason, cmd.note);
            if (!r) return json({ ok: false, error: `unknown reason ${cmd.reason} for ${app}`, code: "unknown_reason" }, 400);
            cmd = { ...cmd, reason: r.reason, note: r.note };
          }
          if (cmd.type === "review" && cmd.secondsSpent !== undefined) cmd = { ...cmd, secondsSpent: Math.min(REVIEW_SECONDS_MAX, Math.max(0, Number(cmd.secondsSpent) || 0)) };
          if (!QUIET.has(cmd.type)) { const no = await record(u, app, { action: cmd.type, ...target, ok: true, detail: { ...detail, phase: "requested" } }, seen); if (no) return no; }
          if (revision !== modeRevision) {
            if (!QUIET.has(cmd.type)) await record(u, app, { action: cmd.type, ...target, ok: false, detail: { ...detail, phase: "result", code: "mode_changed" } }, seen);
            return modeChanged();
          }
          const r = await (await source(seen, app)).control(cmd, u.id);
          if (r.ok && cmd.type === "lens") { if (cmd.on) lensOn.add(`${u.id}|${app}`); else lensOn.delete(`${u.id}|${app}`); }
          if (r.ok && cmd.type === "reset") for (const k of [...lensOn]) if (k.endsWith(`|${app}`)) lensOn.delete(k);
          if (r.ok && (cmd.type === "lens" || cmd.type === "reset")) for (const ws of sockets) if (ws.data.app === app) ws.data.truth = truthFor(ws.data.user, app);
          if (!QUIET.has(cmd.type)) { const row = resultRow(r); await record(u, app, { action: cmd.type, ...target, ok: row.ok, detail: { ...detail, ...row.detail } }, seen); }
          return json(r, statusOf(r));
        }),
      },
      "/api/safety": {
        GET: domainGuard(async (req, u, app, seen, domains) => {
          const readMode = seen, revision = modeRevision;
          const no = await record(u, app, { action: "read_safety", ok: true, ...(domains ? { detail: { domains } } : {}) }, readMode);
          if (no) return no;
          if (revision !== modeRevision) return modeChanged();
          if (!domains) {
            const safety = await (await source(readMode, app)).safety();
            return revision === modeRevision ? json(safety) : modeChanged();
          }
          const explicit = explicitAppParam(req);
          const apps = explicit && explicit !== DEFAULT_APP ? [app] : unifiedAppsForDomains(u, readMode, domains, ["safety"]);
          const parts = await Promise.all(apps.map(async a => {
            const src = await source(readMode, a);
            const st = src.state();
            const info = await src.safety();
            return filterSafetyByDomains(info, st.members, st.opportunities, domains);
          }));
          if (revision !== modeRevision) return modeChanged();
          return json(parts.length === 1 ? parts[0]! : mergeSafety(parts));
        }, ["safety"]),
        POST: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          const parsed = await readJsonBody<SafetyAction | null>(req, null);
          if (parsed instanceof Response) return parsed;
          const a = parsed.body;
          const v = checkSafety(a);
          if (typeof v === "string") return json({ ok: false, error: v, code: "bad_action" }, 400);
          const target = v.action === "close" ? { targetType: "case" as const, targetId: v.caseId } : v.action === "dismiss" ? { targetType: "report" as const, targetId: v.reportId } : { targetType: "member" as const, targetId: v.memberId };
          const extra = v.action === "ban" ? { by: v.by } : {};
          const report = "reportId" in v && v.reportId ? { reportId: v.reportId } : {};
          const no = await record(u, app, { action: `safety_${v.action}`, ...target, ok: true, ...(v.note ? { reason: v.note } : {}), detail: { phase: "requested", ...extra, ...report } }, seen);
          if (no) return no;
          if (revision !== modeRevision) {
            await record(u, app, { action: `safety_${v.action}`, ...target, ok: false, detail: { phase: "result", ...extra, ...report, code: "mode_changed" } }, seen);
            return modeChanged();
          }
          const r = await (await source(seen, app)).safetyAction(v, u.id);
          const row = resultRow(r);
          await record(u, app, { action: `safety_${v.action}`, ...target, ok: row.ok, detail: { ...extra, ...report, ...row.detail } }, seen);
          return json(r, statusOf(r));
        }, ["safety"]),
      },
      "/api/safety/ts-incidents": {
        GET: guard(async (_req, u, app, seen) => {
          const no = await record(u, app, { action: "read_ts_incidents", ok: true }, seen);
          if (no) return no;
          return json({ ok: true, ...tsRunbook.snapshot() });
        }, ["safety"]),
      },
      "/api/safety/age-conflict": {
        POST: guard(async (req, u, app, seen) => {
          const parsed = await readJsonBody<{
            memberId?: unknown;
            personId?: unknown;
            conflictSignals?: unknown;
            triggerTeenStop?: unknown;
            officerName?: unknown;
            reason?: unknown;
          } | null>(req, null);
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const memberId = typeof b?.memberId === "string" ? b.memberId.trim().slice(0, 128) : "";
          const personId = typeof b?.personId === "string" ? b.personId.trim().slice(0, 128) : undefined;
          const officerName = typeof b?.officerName === "string" ? b.officerName.trim().slice(0, 128) : "";
          const reason = typeof b?.reason === "string" ? b.reason.trim().slice(0, 500) : "";
          const conflictSignals = Array.isArray(b?.conflictSignals)
            ? b.conflictSignals.filter((s): s is string => typeof s === "string").map((s) => s.trim().slice(0, 120)).filter(Boolean).slice(0, 20)
            : [];
          const triggerTeenStop = b?.triggerTeenStop === true;
          if (!memberId || officerName.length < 2 || reason.length < PERSON_REASON_MIN) {
            return json(
              {
                ok: false,
                code: "bad_action",
                error: "memberId, officerName (2+ chars), and reason (5+ chars) are required.",
              },
              400,
            );
          }
          const no = await record(
            u,
            app,
            {
              action: "safety_age_conflict_quarantine",
              targetType: "member",
              targetId: memberId,
              reason,
              ok: true,
              detail: { officerName, conflictSignals, triggerTeenStop, teenReady: false, status: "HeldForStaff" },
            },
            seen,
          );
          if (no) return no;
          const incident = tsRunbook.quarantineAgeConflict({
            app,
            memberId,
            personId,
            conflictSignals,
            triggerTeenStop,
            officerName,
            actor: u.id,
            reason,
          });
          return json({ ok: true, incident }, 201);
        }, ["safety"]),
      },
      "/api/safety/ncmec": {
        POST: guard(async (req, u, app, seen) => {
          const parsed = await readJsonBody<{
            memberId?: unknown;
            personId?: unknown;
            severity?: unknown;
            evidenceSummary?: unknown;
            triggerTeenStop?: unknown;
            officerName?: unknown;
            reason?: unknown;
          } | null>(req, null);
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const memberId = typeof b?.memberId === "string" ? b.memberId.trim().slice(0, 128) : "";
          const personId = typeof b?.personId === "string" ? b.personId.trim().slice(0, 128) : undefined;
          const officerName = typeof b?.officerName === "string" ? b.officerName.trim().slice(0, 128) : "";
          const reason = typeof b?.reason === "string" ? b.reason.trim().slice(0, 500) : "";
          const evidenceSummary = typeof b?.evidenceSummary === "string" ? b.evidenceSummary.trim().slice(0, 2000) : "";
          const triggerTeenStop = b?.triggerTeenStop === true;
          if (!memberId || !isValidNcmecSeverity(b?.severity) || officerName.length < 2 || reason.length < PERSON_REASON_MIN || !evidenceSummary) {
            return json(
              {
                ok: false,
                code: "bad_action",
                error: "memberId, valid severity (csam_suspected|grooming_solicitation|minor_exploitation), evidenceSummary, officerName (2+ chars), and reason (5+ chars) are required.",
              },
              400,
            );
          }
          const prepared = tsRunbook.prepareNcmecEscalation({
            app,
            memberId,
            personId,
            severity: b.severity,
            evidenceSummary,
            triggerTeenStop,
            officerName,
            actor: u.id,
            reason,
          });
          // Audit log written BEFORE mutating state (fail-closed 503 if audit sink unavailable).
          // Records statute, report ref, SHA-256 evidence digest, and named T&S Officer — never raw sensitive evidence text.
          const no = await record(
            u,
            app,
            {
              action: "safety_ncmec_escalation",
              targetType: "member",
              targetId: memberId,
              reason,
              ok: true,
              detail: {
                statute: prepared.statute,
                ncmecReportRef: prepared.ncmecReportRef,
                severity: prepared.severity,
                preservationHoldDays: prepared.preservationHoldDays,
                evidenceDigestSha256: prepared.evidenceDigestSha256,
                officerName: prepared.officerName,
                triggerTeenStop,
              },
            },
            seen,
          );
          if (no) return no;
          const incident = tsRunbook.commitNcmecEscalation(prepared);
          return json({ ok: true, incident }, 201);
        }, ["safety"]),
      },
      // Held texts: the leak guard's parked texts and held relay items (real mode, from the Network service).
      // Safety or admin; each read and each decision is audited; a decision needs a reason of 5+ characters.
      "/api/held/:id/photo": {
        GET: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          const refused = await heldStepRefusal(u, app, seen, "ReadHeldRelay", "read_relay_photo");
          if (refused) return refused;
          const id = decodeParam(req.params.id, "held item id");
          if (id instanceof Response) return id;
          const reason = req.headers.get("x-network-reason")?.trim() ?? "";
          if (!PHOTO_ITEM.test(id) || reason.length < PERSON_REASON_MIN || reason.length > 500) return json({ error: "A selected item and review reason are required." }, 400);
          const src = await source(seen, app);
          if (!src.heldPhoto) return json({ error: "Selected photo review is unavailable." }, 404);
          const no = await record(u, app, { action: "read_relay_photo", targetType: "case", targetId: id, reason, ok: true }, seen);
          if (no) return no;
          if (revision !== modeRevision) return modeChanged();
          if (!revealCurrent(u, app, seen)) return forbidden("photo access is no longer active");
          const key = revealKey(u, app, `relay-photo:${id}`, seen);
          photoPreviews.delete(key);
          const response = await src.heldPhoto(id, u.id, reason), token = response.headers.get("x-network-photo-review-token"), until = Number(token?.split(".")[0]);
          if (!response.ok) {
            const headers = new Headers(response.headers);
            headers.delete("x-network-photo-review-token");
            for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
            return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
          }
          const now = clock.now();
          if (!token || !Number.isSafeInteger(until) || until <= now) { await response.body?.cancel(); return json({ error: "This photo preview expired. Load it again." }, 409); }
          if (revision !== modeRevision) { await response.body?.cancel(); return modeChanged(); }
          if (!revealCurrent(u, app, seen, until)) {
            await response.body?.cancel();
            return forbidden("photo access is no longer active");
          }
          for (const [k, v] of photoPreviews) if (v.until <= now) photoPreviews.delete(k);
          if (photoPreviews.size >= 1000) { await response.body?.cancel(); return json({ error: "Too many active previews. Retry shortly." }, 429); }
          // The service sets until on its own clock: the console keeps the preview at most 5 minutes on its clock.
          photoPreviews.set(key, { token, until: Math.min(until, now + PHOTO_PREVIEW_MS, u.expiresAt ?? Infinity) });
          const headers = new Headers(response.headers);
          headers.delete("x-network-photo-review-token");
          for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
          return new Response(response.body, { status: 200, headers });
        }),
      },
      "/api/held": {
        GET: guard(async (req, u, app, seen) => {
          const queue = new URL(req.url).searchParams.get("queue");
          const revision = modeRevision;
          const refused = await heldStepRefusal(u, app, seen, "ReadHeldRelay", "read_held_texts");
          if (refused) return refused;
          if (queue !== "leak" && queue !== "relay") return json({ ok: false, error: "queue must be leak or relay", code: "bad_queue" }, 400);
          const src = await source(seen, app);
          if (!src.held) return json({ ok: false, error: "held texts exist on real data only", code: "real_only" }, 404);
          const no = await record(u, app, { action: "read_held_texts", ok: true, detail: { queue } });
          if (no) return no;
          if (revision !== modeRevision) return modeChanged();
          if (!revealCurrent(u, app, seen)) return forbidden("queue access is no longer active");
          const r = await src.held(queue, u.id);
          if (revision !== modeRevision) return modeChanged();
          if (!revealCurrent(u, app, seen)) return forbidden("queue access is no longer active");
          return json(r, r.ok ? 200 : r.code === "not_available" ? 404 : 502);
        }),
        POST: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          const parsed = await readJsonBody<{ queue?: unknown; id?: unknown; decision?: unknown; reason?: unknown; photoReviewed?: unknown } | null>(req, null);
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const refused = await heldStepRefusal(u, app, seen, "DecideHeldRelay", b?.decision === "release" || b?.decision === "reject" ? `held_${b.decision}` : "held_decision");
          if (refused) return refused;
          const reason = typeof b?.reason === "string" ? b.reason.trim().slice(0, 500) : "";
          if (!b || (b.queue !== "leak" && b.queue !== "relay") || typeof b.id !== "string" || !b.id || b.id.length > 300 || (b.decision !== "release" && b.decision !== "reject")
            || (b.queue === "relay" && !PHOTO_ITEM.test(b.id))) {
            return json({ ok: false, error: "queue (leak or relay), id (a held photo for relay) and decision (release or reject) are required", code: "bad_action" }, 400);
          }
          if (reason.length < PERSON_REASON_MIN) return json({ ok: false, error: `a reason (at least ${PERSON_REASON_MIN} characters) is required`, code: "reason_required" }, 400);
          const src = await source(seen, app);
          if (!src.heldDecision) return json({ ok: false, error: "held texts exist on real data only", code: "real_only" }, 404);
          const photo = b.queue === "relay";
          const preview = photo ? photoPreviews.get(revealKey(u, app, `relay-photo:${b.id}`, seen)) : undefined;
          if (photo && b.decision === "release" && (b.photoReviewed !== true || !preview || preview.until <= clock.now())) {
            return json({ ok: false, error: "Load and review this selected photo before releasing it.", code: "photo_preview_required" }, 409);
          }
          const target = { targetType: "case" as const, targetId: `${b.queue}:${b.id}` };
          const no = await record(u, app, { action: `held_${b.decision}`, ...target, ok: true, reason, detail: { phase: "requested", queue: b.queue } }, seen);
          if (no) return no;
          if (revision !== modeRevision) {
            await record(u, app, { action: `held_${b.decision}`, ...target, ok: false, detail: { phase: "result", queue: b.queue, code: "mode_changed" } }, seen);
            return modeChanged();
          }
          if (!revealCurrent(u, app, seen)) {
            await record(u, app, { action: `held_${b.decision}`, ...target, ok: false, detail: { phase: "result", queue: b.queue, code: "forbidden" } }, seen);
            return forbidden("queue access is no longer active");
          }
          if (photo && b.decision === "release" && (!preview || preview.until <= clock.now() ||
              photoPreviews.get(revealKey(u, app, `relay-photo:${b.id}`, seen)) !== preview)) {
            await record(u, app, { action: `held_${b.decision}`, ...target, ok: false, detail: { phase: "result", queue: b.queue, code: "photo_preview_required" } }, seen);
            return json({ ok: false, error: "Load and review this selected photo before releasing it.", code: "photo_preview_required" }, 409);
          }
          const r = await src.heldDecision(b.queue, b.id, b.decision, reason, u.id, photo && b.decision === "release" ? preview!.token : undefined);
          if (photo && r.ok) photoPreviews.delete(revealKey(u, app, `relay-photo:${b.id}`, seen));
          const row = resultRow(r);
          await record(u, app, { action: `held_${b.decision}`, ...target, ok: row.ok, detail: { queue: b.queue, ...row.detail } }, seen);
          return json(r, r.code === "service_missing" ? 404 : statusOf(r));
        }),
      },
      "/api/bias": guard(async (_r, u, app, seen) => {
        const revision = modeRevision;
        const src = await source(seen, app);
        if (revision !== modeRevision) return modeChanged();
        if (!src.bias) return json({ ok: false, error: "the bias monitor runs on real data only (pnpm run sim measures it in simulation)", code: "real_only" }, 404);
        const no = await record(u, app, { action: "read_bias", ok: true }, seen);
        if (no) return no;
        if (revision !== modeRevision) return modeChanged();
        const r = await src.bias(u.id);
        return revision === modeRevision ? json(r, r.ok ? 200 : 502) : modeChanged();
      }, ["analyst"]),
      "/api/ops/cost": guard(async (req, u, app, seen) => {
        const revision = modeRevision;
        if (seen !== "real") return json({ ok: false, error: "costs are recorded on real data only", code: "real_only" }, 404);
        const days = Number(new URL(req.url).searchParams.get("days")) || 14;
        const r = await costs.summary(app, clock.now(), { days, everyApp: hasEverywhere(u, "admin") || hasEverywhere(u, "analyst") });
        if (revision !== modeRevision) return modeChanged();
        return r ? json({ ok: true, ...r }) : json({ ok: false, error: "no database configured", code: "not_configured" }, 503);
      }, ["analyst"]),
      "/api/config": guard(async (_r, _u, app, seen) => {
        const revision = modeRevision;
        const cfg = await (await source(seen, app)).config();
        return revision === modeRevision ? json({ ...cfg, tileUrl }) : modeChanged();
      }, ["analyst"]),
      "/api/gatherings": { GET: gatheringRoute("list"), POST: gatheringRoute("draft") },
      "/api/gatherings/:id/review": { POST: gatheringRoute("review") },
      "/api/audit": guard(async (req, u, app) => {
        const q = new URL(req.url).searchParams;
        const no = await record(u, app, { action: "read_audit", ok: true });
        if (no) return no;
        const every = hasEverywhere(u, "admin") && !q.get("app");
        const rows = await audit.list({ limit: Math.min(1000, Number(q.get("limit")) || 200), actor: q.get("actor") ?? undefined, targetType: q.get("targetType") ?? undefined, targetId: q.get("targetId") ?? undefined, ...(every ? {} : { apps: [app] }) });
        return json({ sink: audit.kind, entries: rows });
      }, []),
      "/api/search": domainGuard(async (req, u, app, seen, domains) => {
        const q = (new URL(req.url).searchParams.get("q") ?? "").trim();
        if (q.length < 2 || q.length > 200) return json({ error: "q must be 2-200 characters" }, 400);
        const no = await record(u, app, { action: "search", targetType: "search", ok: true, detail: { qLength: q.length, ...(domains ? { domains } : {}) } }, seen);
        if (no) return no;
        if (!domains) return json(await (await source(seen, app)).search(q));
        const explicit = explicitAppParam(req);
        const apps = explicit && explicit !== DEFAULT_APP ? [app] : unifiedAppsForDomains(u, seen, domains, ["safety"]);
        const allow = new Set(domains);
        const hitGroups = await Promise.all(apps.map(async a => {
          const src = await source(seen, a);
          const st = src.state();
          const memberMap = new Map(st.members.map(m => [m.id, m]));
          const oppMap = new Map(st.opportunities.map(o => [o.id, o]));
          const hits = await src.search(q);
          return hits.filter(h => {
            const opp = h.opportunityId ? oppMap.get(h.opportunityId) : undefined;
            if (opp) return allow.has(oppDomainOf(opp));
            const m = memberMap.get(h.memberId);
            return m ? memberDomainsOf(m).some(d => allow.has(d)) : allow.has(inferDomain({ app: a }));
          });
        }));
        return json(hitGroups.flat().sort((a, b) => b.t - a.t).slice(0, 100));
      }, ["safety"]),
      "/api/analytics/funnel": guard(async (req, u, app, seen) => {
        const no = await record(u, app, { action: "read_analytics", targetType: "analytics", targetId: "funnel", ok: true }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.analyticsFunnel) return json({ error: "analytics unavailable" }, 503);
        const filter = parseAnalyticsFilter(new URL(req.url), app);
        return json(await src.analyticsFunnel(filter));
      }, ANALYTICS_ROLES),
      "/api/analytics/cohorts": guard(async (req, u, app, seen) => {
        const no = await record(u, app, { action: "read_analytics", targetType: "analytics", targetId: "cohorts", ok: true }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.analyticsCohorts) return json({ error: "analytics unavailable" }, 503);
        const filter = parseAnalyticsFilter(new URL(req.url), app);
        return json(await src.analyticsCohorts(filter));
      }, ANALYTICS_ROLES),
      "/api/analytics/timeseries": guard(async (req, u, app, seen) => {
        const no = await record(u, app, { action: "read_analytics", targetType: "analytics", targetId: "timeseries", ok: true }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.analyticsTimeSeries) return json({ error: "analytics unavailable" }, 503);
        const url = new URL(req.url);
        const granularity = normalizeTimeSeriesGranularity(url.searchParams.get("granularity"));
        const filter = parseAnalyticsFilter(url, app);
        return json(await src.analyticsTimeSeries(granularity, filter));
      }, ANALYTICS_ROLES),
      "/api/analytics/heatmap": guard(async (req, u, app, seen) => {
        const no = await record(u, app, { action: "read_analytics", targetType: "analytics", targetId: "heatmap", ok: true }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.analyticsHeatmap) return json({ error: "analytics unavailable" }, 503);
        const filter = parseAnalyticsFilter(new URL(req.url), app);
        return json(await src.analyticsHeatmap(filter));
      }, ANALYTICS_ROLES),
      "/api/analytics/anomalies": guard(async (req, u, app, seen) => {
        const no = await record(u, app, { action: "read_analytics", targetType: "analytics", targetId: "anomalies", ok: true }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.analyticsAnomalies) return json({ error: "analytics unavailable" }, 503);
        const filter = parseAnalyticsFilter(new URL(req.url), app);
        return json(await src.analyticsAnomalies(filter));
      }, ANALYTICS_ROLES),
      "/api/analytics/slice": {
        POST: guard(async (req, u, app, seen) => {
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const body = parsed.body;
          const format = body.format === "csv" ? "csv" : "json";
          if (typeof body.sql === "string") {
            if (!allowed(u, SQL_ROLES, app, seen)) {
              const no = await record(u, app, { action: "read_analytics_sql", targetType: "analytics", ok: false, detail: { refused: "forbidden" } }, seen);
              return no ?? forbidden(`SQL analytics needs ${["admin", ...SQL_ROLES].join(" or ")} for ${app}`);
            }
            const check = validateReadOnlyAnalyticsSql(body.sql);
            if (!check.ok) {
              const no = await record(u, app, { action: "read_analytics_sql", targetType: "analytics", ok: false, detail: { refused: check.code } }, seen);
              return no ?? json({ ok: false, error: check.error, code: check.code }, 400);
            }
            const no = await record(u, app, { action: "read_analytics_sql", targetType: "analytics", ok: true, detail: { length: check.sql.length } }, seen);
            if (no) return no;
            const src = await source(seen, app);
            if (!src.analyticsSql) return json({ ok: false, error: "SQL analytics unavailable" }, 503);
            let result;
            try {
              result = await src.analyticsSql(check.sql);
            } catch (e) {
              const msg = (e as Error).message || "SQL analytics query failed";
              const status = msg.includes("unavailable") ? 503 : 400;
              return json({ ok: false, error: msg, code: status === 503 ? "analytics_sql_unavailable" : "analytics_sql_error" }, status);
            }
            if (format === "csv") {
              const exp = exportAnalyticsPayload(result, "csv");
              return new Response(exp.body, { status: 200, headers: { ...SECURITY_HEADERS, "content-type": exp.contentType } });
            }
            return json(result);
          }
          const norm = normalizeSliceQuery(body, app);
          if (!norm.ok) return json({ ok: false, error: norm.error, code: "bad_slice_query" }, 400);
          const no = await record(u, app, { action: "read_analytics_slice", targetType: "analytics", ok: true, detail: { metric: norm.query.metric, format } }, seen);
          if (no) return no;
          const src = await source(seen, app);
          if (!src.analyticsSlice) return json({ ok: false, error: "analytics unavailable" }, 503);
          const result = await src.analyticsSlice(norm.query);
          if (format === "csv") {
            const exp = exportAnalyticsPayload(result, "csv");
            return new Response(exp.body, { status: 200, headers: { ...SECURITY_HEADERS, "content-type": exp.contentType } });
          }
          return json(result);
        }, ANALYTICS_ROLES),
      },
      "/api/trajectories": guard(async (req, u, app, seen) => {
        const no = await record(u, app, { action: "read_trajectories", targetType: "trajectory", ok: true }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.trajectories) return json({ traces: [], hotTail: [], driver: "memory" });
        const sp = new URL(req.url).searchParams;
        const query: TrajectoryQuery = {
          appId: app,
          ...(sp.get("kind") ? { kind: sp.get("kind") as TrajectoryKind } : {}),
          ...(sp.get("status") ? { status: sp.get("status") as TrajectoryStatus } : {}),
          ...(sp.get("flag") ? { flag: sp.get("flag")! } : {}),
          ...(sp.get("entityId") ? { entityId: sp.get("entityId")! } : {}),
          ...(sp.get("traceId") ? { traceId: sp.get("traceId")! } : {}),
          limit: Math.min(200, Math.max(1, Number(sp.get("limit")) || 50)),
        };
        return json(await src.trajectories(query, { allowPayload: false }));
      }, TRAJECTORY_ROLES),
      "/api/trajectories/:traceId": guard(async (req, u, app, seen) => {
        let traceId: string;
        try { traceId = decodeURIComponent(req.params.traceId!); } catch { return json({ error: "invalid traceId" }, 400); }
        if (!traceId || traceId.length > 200) return json({ error: "invalid traceId" }, 400);
        const revision = modeRevision;
        const params = new URL(req.url).searchParams;
        const requested = params.get("decrypt") === "1" && allowed(u, ["safety"], app, seen);
        const memberId = params.get("memberId");
        const grant = requested && seen === "real" && memberId ? revealFor(u, app, memberId, seen) : undefined;
        const allowPayload = requested && (seen === "game" || !!grant);
        const no = await record(u, app, {
          action: "read_trajectory", targetType: "trajectory", targetId: traceId, ok: true,
          ...(grant ? { detail: { revealed: true, memberId: grant.memberId }, reason: grant.reason } : {}),
        }, seen);
        if (no) return no;
        const src = await source(seen, app);
        if (!src.trajectoryDetail) return json({ traceId, manifest: null, spans: [] });
        const read = { id: grant?.memberId ?? "", readMode: seen, revision, grant };
        const refused = memberReadRefusal(u, app, read);
        if (refused) return refused;
        const detail = await src.trajectoryDetail(traceId, { decrypt: allowPayload, allowPayload, memberId: grant?.memberId });
        return memberReadRefusal(u, app, read) ?? json(detail);
      }, TRAJECTORY_ROLES),
      "/api/mocks/manifest": guard(async (_req, u, app, seen) => {
        const target = await resolveMockTarget(seen, app);
        if (!target) return json({ ok: false, error: "mock services are off in real mode", code: "real_only" }, 403);
        const no = await record(u, app, { action: "read_mock_manifest", targetType: "mock", ok: true }, seen);
        if (no) return no;
        return json(await readManifestSummary(target.url, seen));
      }, SIM),
      "/api/mocks/traffic": guard(async (req, u, app, seen) => {
        const target = await resolveMockTarget(seen, app);
        if (!target) return json({ ok: false, error: "mock services are off in real mode", code: "real_only" }, 403);
        const no = await record(u, app, { action: "read_mock_traffic", targetType: "mock", ok: true }, seen);
        if (no) return no;
        const sp = new URL(req.url).searchParams;
        const serviceParam = sp.get("service")?.trim() || undefined;
        const statusNum = sp.get("status") !== null ? Number(sp.get("status")) : undefined;
        const limitNum = sp.get("limit") !== null ? Number(sp.get("limit")) : undefined;
        if (target.src?.mockTraffic) {
          try {
            return json(await target.src.mockTraffic({
              ...(serviceParam ? { service: serviceParam } : {}),
              ...(statusNum !== undefined && Number.isFinite(statusNum) ? { status: statusNum } : {}),
              ...(limitNum !== undefined && Number.isFinite(limitNum) ? { limit: limitNum } : {}),
            }));
          } catch {
            return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          }
        }
        const params = new URLSearchParams();
        if (serviceParam) params.set("service", serviceParam);
        if (statusNum !== undefined && Number.isFinite(statusNum)) params.set("status", String(statusNum));
        if (limitNum !== undefined && Number.isFinite(limitNum)) params.set("limit", String(Math.min(500, Math.max(1, limitNum))));
        const upstream = await fetchMockUpstream(`${target.url}/_mock/traffic${params.size ? `?${params.toString()}` : ""}`);
        if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
        const data = (await upstream.json().catch(() => ({}))) as {
          entries?: unknown[];
          stats?: { total?: number; byService?: Record<string, number>; byStatus?: Record<string, number> };
        };
        const entries = normalizeRawTrafficEntries(Array.isArray(data.entries) ? data.entries : []);
        const byService: Record<string, number> = {};
        const byStatus: Record<string, number> = {};
        for (const e of entries) {
          byService[e.service] = (byService[e.service] ?? 0) + 1;
          const stKey = String(e.status);
          byStatus[stKey] = (byStatus[stKey] ?? 0) + 1;
        }
        const upstreamStats = data.stats && typeof data.stats === "object" ? data.stats : undefined;
        const stats = {
          total: typeof upstreamStats?.total === "number" && Number.isFinite(upstreamStats.total) ? upstreamStats.total : entries.length,
          byService: upstreamStats?.byService && typeof upstreamStats.byService === "object" ? upstreamStats.byService : byService,
          byStatus: upstreamStats?.byStatus && typeof upstreamStats.byStatus === "object" ? upstreamStats.byStatus : byStatus,
        };
        return json({ entries, stats, baseUrl: target.url });
      }, SIM),
      "/api/mocks/chaos": {
        GET: guard(async (_req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock chaos is off in real mode", code: "real_only" }, 403);
          const no = await record(u, app, { action: "read_mock_chaos", targetType: "mock", ok: true }, seen);
          if (no) return no;
          if (target.src?.mockChaos) return json({ rules: await target.src.mockChaos() });
          const upstream = await fetchMockUpstream(`${target.url}/_mock/chaos`);
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = (await upstream.json().catch(() => ({}))) as { rules?: UnifiedChaosRule[] };
          return json({ rules: Array.isArray(data.rules) ? data.rules : [] });
        }, SIM),
        POST: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock chaos is off in real mode", code: "real_only" }, 403);
          const parsed = await readJsonBody<{ rule?: UnifiedChaosRule } & Partial<UnifiedChaosRule>>(req, {});
          if (parsed instanceof Response) return parsed;
          const raw = (parsed.body.rule ?? parsed.body) as Partial<UnifiedChaosRule>;
          if (!raw || typeof raw.id !== "string" || !isValidChaosId(raw.id.trim()) || typeof raw.service !== "string" || !raw.service.trim()) {
            return json({ ok: false, error: "chaos rule requires valid id, service, and fault", code: "invalid_chaos" }, 400);
          }
          const faultErr = validateChaosFaultPayload(raw.fault);
          if (faultErr) {
            return json({ ok: false, error: faultErr, code: "invalid_chaos" }, 400);
          }
          const rule: UnifiedChaosRule = {
            id: raw.id.trim(),
            service: raw.service.trim(),
            ...(raw.pathPattern ? { pathPattern: raw.pathPattern } : {}),
            probability: typeof raw.probability === "number" && Number.isFinite(raw.probability) ? Math.max(0, Math.min(1, raw.probability)) : 1,
            fault: raw.fault!,
            enabled: raw.enabled !== false,
          };
          const no = await record(u, app, { action: "write_mock_chaos", targetType: "mock", targetId: rule.id, ok: true, detail: { service: rule.service, fault: rule.fault.kind } }, seen);
          if (no) return no;
          if (target.src?.addMockChaos) {
            const rules = await target.src.addMockChaos(rule);
            return json({ ok: true, rule, rules });
          }
          const upstream = await fetchMockUpstream(`${target.url}/_mock/chaos`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(rule),
          });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = (await upstream.json().catch(() => ({}))) as { rules?: UnifiedChaosRule[] };
          return json({ ok: upstream.ok, rule, rules: Array.isArray(data.rules) ? data.rules : [] }, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
      },
      "/api/mocks/chaos/:id": {
        DELETE: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock chaos is off in real mode", code: "real_only" }, 403);
          let id: string;
          try { id = decodeURIComponent(req.params.id!); } catch { return json({ ok: false, error: "invalid chaos rule id" }, 400); }
          if (!isValidChaosId(id)) return json({ ok: false, error: "invalid chaos rule id" }, 400);
          const no = await record(u, app, { action: "delete_mock_chaos", targetType: "mock", targetId: id, ok: true }, seen);
          if (no) return no;
          if (target.src?.deleteMockChaos) {
            const rules = await target.src.deleteMockChaos(id === "all" ? undefined : id);
            return json({ ok: true, rules });
          }
          const endpoint = id === "all" ? `${target.url}/_mock/chaos` : `${target.url}/_mock/chaos/${encodeURIComponent(id)}`;
          const upstream = await fetchMockUpstream(endpoint, { method: "DELETE" });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = (await upstream.json().catch(() => ({}))) as { rules?: UnifiedChaosRule[] };
          return json({ ok: upstream.ok, rules: Array.isArray(data.rules) ? data.rules : [] }, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
      },
      "/api/mocks/control/requests": guard(async (req, u, app, seen) => {
        const target = await resolveMockTarget(seen, app);
        if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
        const no = await record(u, app, { action: "read_mock_requests", targetType: "mock", ok: true }, seen);
        if (no) return no;
        const sp = new URL(req.url).searchParams;
        const params = new URLSearchParams();
        for (const k of ["path", "method", "namespace", "limit"]) {
          const v = sp.get(k)?.trim();
          if (v) params.set(k, v);
        }
        const upstream = await fetchMockUpstream(`${target.url}/__control/requests${params.size ? `?${params.toString()}` : ""}`);
        if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
        const raw = await upstream.json().catch(() => ({ ok: false, requests: [] }));
        const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : { ok: false, requests: [] };
        const normalizedRequests = normalizeControlRequests(obj.requests);
        const total = typeof obj.total === "number" && Number.isFinite(obj.total) ? obj.total : normalizedRequests.length;
        return json({ ...obj, total, requests: normalizedRequests, baseUrl: target.url }, upstream.ok ? 200 : upstream.status);
      }, SIM),
      "/api/mocks/control/state": guard(async (req, u, app, seen) => {
        const target = await resolveMockTarget(seen, app);
        if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
        const no = await record(u, app, { action: "read_mock_state", targetType: "mock", ok: true }, seen);
        if (no) return no;
        const sp = new URL(req.url).searchParams;
        const params = new URLSearchParams();
        for (const k of ["service", "namespace", "all"]) {
          const v = sp.get(k)?.trim();
          if (v) params.set(k, v);
        }
        const upstream = await fetchMockUpstream(`${target.url}/__control/state${params.size ? `?${params.toString()}` : ""}`);
        if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
        const data = await upstream.json().catch(() => ({ ok: false }));
        return json({ ...(typeof data === "object" && data !== null ? data : { ok: false }), baseUrl: target.url }, upstream.ok ? 200 : upstream.status);
      }, SIM),
      "/api/mocks/control/fault": {
        GET: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
          const no = await record(u, app, { action: "read_mock_fault", targetType: "mock", ok: true }, seen);
          if (no) return no;
          const ns = new URL(req.url).searchParams.get("namespace")?.trim();
          const qs = ns ? `?namespace=${encodeURIComponent(ns)}` : "";
          const upstream = await fetchMockUpstream(`${target.url}/__control/fault${qs}`);
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = await upstream.json().catch(() => ({ ok: false, armed: [] }));
          return json(data, upstream.ok ? 200 : upstream.status);
        }, SIM),
        POST: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const body = parsed.body ?? {};
          const validationErr = validateControlFaultPayload(body);
          if (validationErr) {
            return json({ ok: false, error: validationErr, code: "invalid_fault" }, 400);
          }
          const no = await record(u, app, {
            action: "write_mock_fault",
            targetType: "mock",
            targetId: typeof body.path === "string" ? body.path : typeof body.service === "string" ? body.service : "fault",
            ok: true,
            detail: {
              ...(typeof body.service === "string" ? { service: body.service } : {}),
              ...(typeof body.path === "string" ? { path: body.path } : {}),
              ...(typeof body.status === "number" ? { status: body.status } : {}),
              ...(typeof body.delayMs === "number" ? { delayMs: body.delayMs } : {}),
              ...(body.stall === true ? { stall: true } : {}),
            },
          }, seen);
          if (no) return no;
          const upstream = await fetchMockUpstream(`${target.url}/__control/fault`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = await upstream.json().catch(() => ({ ok: false }));
          if (body.clear === true) await target.src?.clearMockChaosCache?.();
          return json(data, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
        DELETE: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
          const no = await record(u, app, { action: "delete_mock_fault", targetType: "mock", ok: true }, seen);
          if (no) return no;
          const sp = new URL(req.url).searchParams;
          const params = new URLSearchParams();
          const ns = sp.get("namespace")?.trim();
          const id = sp.get("id")?.trim();
          if (ns) params.set("namespace", ns);
          if (id) params.set("id", id);
          const qs = params.size ? `?${params.toString()}` : "";
          const upstream = await fetchMockUpstream(`${target.url}/__control/fault${qs}`, { method: "DELETE" });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = await upstream.json().catch(() => ({ ok: false }));
          return json(data, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
      },
      "/api/mocks/control/reset": {
        POST: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
          const parsed = await readJsonBody<{ namespace?: string; all?: boolean }>(req, {});
          if (parsed instanceof Response) return parsed;
          const no = await record(u, app, { action: "reset_mock_control", targetType: "mock", ok: true }, seen);
          if (no) return no;
          const upstream = await fetchMockUpstream(`${target.url}/__control/reset`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(parsed.body ?? {}),
          });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = await upstream.json().catch(() => ({ ok: false }));
          await target.src?.clearMockChaosCache?.();
          return json(data, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
      },
      "/api/mocks/control/citizens": guard(async (req, u, app, seen) => {
        const target = await resolveMockTarget(seen, app);
        if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
        const no = await record(u, app, { action: "read_mock_citizens", targetType: "mock", ok: true }, seen);
        if (no) return no;
        const sp = new URL(req.url).searchParams;
        const params = new URLSearchParams();
        for (const k of ["city", "archetype", "stage", "surface", "converted", "suppressed", "q", "namespace", "limit"]) {
          const v = sp.get(k)?.trim();
          if (v) params.set(k, v);
        }
        const upstream = await fetchMockUpstream(`${target.url}/__control/citizens${params.size ? `?${params.toString()}` : ""}`);
        if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
        const data = await upstream.json().catch(() => ({ ok: false, citizens: [] }));
        return json({ ...(typeof data === "object" && data !== null ? data : { ok: false, citizens: [] }), baseUrl: target.url }, upstream.ok ? 200 : upstream.status);
      }, SIM),
      "/api/mocks/control/citizens/tick": {
        POST: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const body = parsed.body ?? {};
          const no = await record(u, app, { action: "tick_mock_citizens", targetType: "mock", ok: true }, seen);
          if (no) return no;
          const upstream = await fetchMockUpstream(`${target.url}/__control/citizens/tick`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = await upstream.json().catch(() => ({ ok: false }));
          return json(data, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
      },
      "/api/mocks/control/citizens/:id": guard(async (req, u, app, seen) => {
        const target = await resolveMockTarget(seen, app);
        if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
        const id = decodeParam(req.params.id, "citizen id");
        if (id instanceof Response) return id;
        const no = await record(u, app, { action: "read_mock_citizens", targetType: "mock", targetId: id, ok: true }, seen);
        if (no) return no;
        const upstream = await fetchMockUpstream(`${target.url}/__control/citizens/${encodeURIComponent(id)}`);
        if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
        const data = await upstream.json().catch(() => ({ ok: false }));
        return json({ ...(typeof data === "object" && data !== null ? data : { ok: false }), baseUrl: target.url }, upstream.ok ? 200 : upstream.status);
      }, SIM),
      "/api/mocks/control/citizens/:id/trigger": {
        POST: guard(async (req, u, app, seen) => {
          const target = await resolveMockTarget(seen, app);
          if (!target) return json({ ok: false, error: "mock control plane is off in real mode", code: "real_only" }, 403);
          const id = decodeParam(req.params.id, "citizen id");
          if (id instanceof Response) return id;
          const parsed = await readJsonBody<Record<string, unknown>>(req, {});
          if (parsed instanceof Response) return parsed;
          const body = parsed.body ?? {};
          const action = typeof body.action === "string" ? body.action.trim() : "";
          if (!action) return json({ ok: false, error: "citizen trigger action is required", code: "invalid_action" }, 400);
          const no = await record(u, app, { action: "trigger_mock_citizen", targetType: "mock", targetId: id, ok: true, detail: { trigger: action } }, seen);
          if (no) return no;
          const upstream = await fetchMockUpstream(`${target.url}/__control/citizens/${encodeURIComponent(id)}/trigger`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          if (!upstream) return json({ ok: false, error: "mock services unavailable", code: "mock_unavailable" }, 503);
          const data = await upstream.json().catch(() => ({ ok: false }));
          return json(data, upstream.ok ? 200 : upstream.status);
        }, MOCK_WRITE_ROLES),
      },
      "/api/runs/diff": guard(async (req, _u, app, seen) => {
        const revision = modeRevision;
        const q = new URL(req.url).searchParams;
        const runs = (await source(seen, app)).state().engineRuns;
        if (revision !== modeRevision) return modeChanged();
        const a = runs.find(r => r.id === q.get("a")), b = runs.find(r => r.id === q.get("b"));
        if (!a || !b) return json({ error: "unknown run id (a and b must be engine run ids from the state)" }, 404);
        return json(runDiff(a, b));
      }),
      "/api/lab": guard(async (_r, _u, app) => json({ enabled: !realOnly, running: lab.running, runs: await lab.list(app) }), LAB_ROLES),
      "/api/lab/run": {
        POST: guard(async (req, u, app, seen) => {
          const revision = modeRevision;
          if (realOnly || seen !== "game") {
            return json({
              ok: false,
              error: realOnly ? "the simulation lab is off on this server (OBSERVATORY_REAL_ONLY=1)" : "lab runs start in the simulated world only",
              code: "real_only",
            }, 403);
          }
          const parsed = await readJsonBody<{ app?: string } | null>(req, null);
          if (parsed instanceof Response) return parsed;
          const body = parsed.body;
          if (body?.app !== undefined && body.app !== app) return json({ ok: false, error: `the run's app (${body.app}) is not the request's app (${app})`, code: "app_mismatch" }, 400);
          const v = validateLab({ ...body, app });
          if (typeof v === "string") return json({ ok: false, error: v }, 400);
          const queueFull = () => json({ ok: false, error: `the lab queue is full (${LAB_LIMITS.maxQueued} seeds wait at most): try again when runs finish`, code: "queue_full" }, 429);
          if (!lab.canQueue(v.seeds.length)) return queueFull();
          const no = await record(u, app, { action: "lab_run", targetType: "run", ok: true, detail: { arms: v.arms, seeds: v.seeds, days: v.days, app: v.app } }, seen);
          if (no) return no;
          if (revision !== modeRevision) return modeChanged();
          try {
            const run = await lab.start(v, u.id);
            return json({ ok: true, run });
          } catch (error) {
            if (error instanceof LabQueueFullError) return queueFull();
            throw error;
          }
        }, LAB_ROLES),
      },
      "/api/person/lookup": global(async (req, u) => {
        if (!canCrossApp(u)) return forbidden("the cross-app view needs cross_app_safety@* or admin@*");
        const app = appOf(req);
        if (app instanceof Response) return app;
        const member = (new URL(req.url).searchParams.get("member") ?? "").trim();
        if (!member) return json({ error: "member is required" }, 400);
        const pv = peopleView();
        if (pv instanceof Response) return pv;
        const no = await record(u, app, { action: "find_person", targetType: "member", targetId: member, ok: true });
        if (no) return no;
        const personId = await pv.personOf(app, member);
        return personId ? json({ personId }) : json({ error: "no person is linked to this member yet" }, 404);
      }),
      "/api/person/:id": global(async (req, u) => {
        if (!canCrossApp(u)) return forbidden("the cross-app view needs cross_app_safety@* or admin@*");
        const id = decodeParam(req.params.id, "person id");
        if (id instanceof Response) return id;
        const pv = peopleView();
        if (pv instanceof Response) return pv;
        const no = await record(u, undefined, { action: "read_person", targetType: "person", targetId: id, ok: true });
        if (no) return no;
        const p = await pv.summary(id);
        return p ? json(p) : json({ error: "not found" }, 404);
      }),
      "/api/person/:id/open": {
        POST: global(async (req, u) => {
          if (!canCrossApp(u)) return forbidden("the cross-app view needs cross_app_safety@* or admin@*");
          const id = decodeParam(req.params.id, "person id");
          if (id instanceof Response) return id;
          const pv = peopleView();
          if (pv instanceof Response) return pv;
          const parsed = await readJsonBody<{ app?: string; reason?: string }>(req, {});
          if (parsed instanceof Response) return parsed;
          const b = parsed.body;
          const reason = String(b.reason ?? "").trim();
          if (!isAppId(b.app)) return json({ ok: false, error: `app must be one of ${APP_IDS.join(", ")}`, code: "unknown_app" }, 400);
          if (reason.length < PERSON_REASON_MIN) return json({ ok: false, error: `a reason (at least ${PERSON_REASON_MIN} characters) is required`, code: "reason_required" }, 400);
          const no = await record(u, b.app, { action: "open_person_app", targetType: "person", targetId: id, reason, ok: true });
          if (no) return no;
          const panel = await pv.panel(id, b.app);
          return panel ? json(panel) : json({ error: "no membership in that app" }, 404);
        }),
      },
      ...staffStepRoutes({
        identified: h => global(h), appOf, mode: () => mode, record, json,
        current: (user, app, step) => {
          const staff = currentStaff(user);
          return (user.expiresAt === undefined || user.expiresAt > clock.now()) &&
            staffStepAdmitted(step, app, [...rolesFor(staff, app, "real")], globalRolesFor(staff));
        },
        modeRefusal: req => { const said = req.headers.get(MODE_HEADER); return req.method !== "GET" && said && said !== mode ? modeChanged() : undefined; },
        forwarder: async app => { const src = await source("real", app); return src instanceof RealSource ? src.staffStepForward() : undefined; },
      }),
      "/api/*": global(() => json({ error: "not found" }, 404)),
    },
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const site = siteCheck(req);
        if (site) return site;
        const app = appOf(req);
        if (app instanceof Response) return app;
        const ticket = url.searchParams.get("ticket");
        let u: StaffUser | Response;
        if (ticket !== null) {
          const t = tickets.get(ticket);
          tickets.delete(ticket);
          u = t && t.until > clock.now() && t.app === app ? t.user : json({ error: "bad or expired ticket" }, 401);
          if (!(u instanceof Response)) {
            // The ticket holds who asked up to 30 s ago: the sign-in may have expired, or a role may
            // have been taken away since. Check both again, as identify and recheck do.
            if (u.expiresAt !== undefined && u.expiresAt <= clock.now()) return json({ error: "sign-in expired" }, 401);
            if (u.via === "sso") u = { ...staffUser(u.id, ssoGrants(u.id, auth), "sso"), ...(u.expiresAt !== undefined ? { expiresAt: u.expiresAt } : {}), secondFactor: u.secondFactor === true };
          }
        } else u = await identify(req);
        if (u instanceof Response) return u;
        const roles = rolesFor(u, app, mode);
        if (!roles.size) return forbidden(`no role for ${app}`);
        const data: WsData = { app, user: u, cls: viewClass(roles), truth: truthFor(u, app), grantsKey: grantsFingerprint(u, app, mode) };
        return srv.upgrade(req, { data, headers: SECURITY_HEADERS }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      return new Response("not found", { status: 404, headers: SECURITY_HEADERS });
    },
    websocket: {
      open(ws: ServerWebSocket<WsData>) {
        sockets.add(ws);
        ws.subscribe(TOPIC);
        if (safeSend(ws, JSON.stringify({ type: "hello", mode, app: ws.data.app }))) {
          scheduleExpiry(ws);
        }
      },
      message() { },
      close(ws: ServerWebSocket<WsData>) {
        clearExpiryTimer(ws);
        sockets.delete(ws);
        ws.unsubscribe(TOPIC);
      },
    },
  });

  const checkTimer = setInterval(() => { for (const ws of [...sockets]) recheck(ws); }, opts.socketCheckMs ?? 15_000);
  checkTimer.unref?.();
  if (!LOOPBACK.has(hostname)) console.warn(`Observatory: listening on ${hostname}, not only on this machine. Anyone with a token can use the API.`);
  const url = `http://${ANY_INTERFACE.has(hostname) ? "127.0.0.1" : hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname}:${server.port}`;
  return {
    server, url, token: adminToken, openUrl: adminToken ? `${url}/#token=${encodeURIComponent(adminToken)}` : `${url}/`, mode: () => mode, source, setMode, audit, lab, corporation,
    async stop() {
      clearInterval(checkTimer);
      for (const timer of expiryTimers.values()) clearTimeout(timer);
      expiryTimers.clear();
      reveals.clear();
      pendingReveals.clear();
      tickets.clear();
      photoPreviews.clear();
      lastRead.clear();
      try { await lab.dispose(); }
      finally {
        stored?.stop();
        for (const [k, s] of sources) { unsub.get(k)?.(); await s.dispose(); }
        server.stop(true);
        await audit.close();
        await people?.close();
        await costs.close();
        await rolesSql?.close();
      }
    },
  };
}

function memberDomainsOf(m: ObsMember): readonly DomainId[] {
  if (m.domains?.length) return m.domains;
  return [inferDomain({ app: m.sourceApp })];
}

function oppDomainOf(o: ObsOpportunity): DomainId {
  return o.domain ?? inferDomain({ app: o.sourceApp, category: o.category, generator: o.generator, workIntroChannel: o.workIntroChannel });
}

function requestDomainOf(r: ObsRequest): DomainId {
  return r.domain ?? inferDomain({ category: r.category });
}

function filterStateByDomains(s: ObsState, domains: readonly DomainId[]): ObsState {
  const allow = new Set(domains);
  const members = s.members.filter(m => memberDomainsOf(m).some(d => allow.has(d)));
  const memberIds = new Set(members.map(m => m.id));
  const memberMap = new Map(s.members.map(m => [m.id, m]));
  const opportunities = s.opportunities.filter(o => allow.has(oppDomainOf(o)));
  const oppMap = new Map(s.opportunities.map(o => [o.id, o]));
  const edges = s.edges.filter(e => memberIds.has(e.from) && memberIds.has(e.to));
  const feed = s.feed.filter(x => {
    if (x.domain) return allow.has(x.domain);
    const o = x.opportunityId ? oppMap.get(x.opportunityId) : undefined;
    if (o) return allow.has(oppDomainOf(o));
    const ms = (x.members ?? []).map(id => memberMap.get(id)).filter((m): m is ObsMember => !!m);
    if (ms.length) return ms.some(m => memberDomainsOf(m).some(d => allow.has(d)));
    return allow.has("friendship");
  });
  const requests = s.requests?.filter(r => allow.has(requestDomainOf(r)));
  const byCity: Record<string, number> = {}, byState: Record<string, number> = {};
  let joined = 0;
  for (const m of members) {
    byState[m.state] = (byState[m.state] ?? 0) + 1;
    if (m.joined) { joined++; byCity[m.city] = (byCity[m.city] ?? 0) + 1; }
  }
  const proposalsBySource: Record<string, number> = {}, oppsByState: Record<string, number> = {};
  let proposals = 0;
  for (const o of opportunities) {
    if (o.source === "shadow") continue;
    proposals++;
    proposalsBySource[o.source] = (proposalsBySource[o.source] ?? 0) + 1;
    oppsByState[o.state] = (oppsByState[o.state] ?? 0) + 1;
  }
  const edgesByType: Record<string, number> = {};
  for (const e of edges) edgesByType[e.type] = (edgesByType[e.type] ?? 0) + 1;
  return {
    ...s,
    members, edges, opportunities, feed,
    ...(requests ? { requests } : {}),
    stats: { ...s.stats, members: members.length, joined, byCity, byState, proposals, proposalsBySource, oppsByState, edgesByType },
  };
}

function sumMaps(maps: Record<string, number>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of maps) for (const [k, v] of Object.entries(m)) out[k] = (out[k] ?? 0) + v;
  return out;
}

function mergeStates(parts: { app: AppId; state: ObsState }[]): ObsState {
  const first = parts[0]!.state;
  const members = new Map<string, ObsMember>();
  const edges = new Map<string, ObsEdge>();
  const opps = new Map<string, ObsOpportunity>();
  const reqs = new Map<string, ObsRequest>();
  const runs = new Map<string, ObsState["engineRuns"][number]>();
  const feed: ObsFeedItem[] = [];
  for (const { app, state } of parts) {
    for (const m of state.members) {
      const prev = members.get(m.id);
      if (prev) {
        const merged = new Set<DomainId>([...memberDomainsOf(prev), ...memberDomainsOf(m)]);
        members.set(m.id, { ...prev, domains: DOMAIN_IDS.filter(d => merged.has(d)) });
      } else {
        members.set(m.id, { ...m, sourceApp: m.sourceApp ?? app });
      }
    }
    for (const e of state.edges) if (!edges.has(e.id)) edges.set(e.id, e);
    for (const o of state.opportunities) if (!opps.has(o.id)) opps.set(o.id, { ...o, sourceApp: o.sourceApp ?? app });
    for (const r of state.requests ?? []) if (!reqs.has(r.id)) reqs.set(r.id, r);
    for (const run of state.engineRuns) if (!runs.has(run.id)) runs.set(run.id, run);
    for (const f of state.feed) feed.push(f);
  }
  feed.sort((a, b) => a.t - b.t || a.seq - b.seq);
  const reindexedFeed = feed.slice(-400).map((f, i) => ({ ...f, seq: i + 1 }));
  const statsList = parts.map(p => p.state.stats);
  const sum = (f: (s: ObsStats) => number) => statsList.reduce((acc, s) => acc + f(s), 0);
  const mergedStats: ObsStats = {
    ...first.stats,
    members: members.size,
    joined: [...members.values()].filter(m => m.joined).length,
    byCity: sumMaps(statsList.map(s => s.byCity)),
    byState: sumMaps(statsList.map(s => s.byState)),
    messages: sum(s => s.messages), inbound: sum(s => s.inbound), outbound: sum(s => s.outbound), proactive: sum(s => s.proactive),
    proposals: sum(s => s.proposals), proposalsBySource: sumMaps(statsList.map(s => s.proposalsBySource)),
    oppsByState: sumMaps(statsList.map(s => s.oppsByState)), invites: sum(s => s.invites), accepts: sum(s => s.accepts), declines: sum(s => s.declines),
    meetingsScheduled: sum(s => s.meetingsScheduled), meetingsHeld: sum(s => s.meetingsHeld), attended: sum(s => s.attended),
    noShows: sum(s => s.noShows), cancelledWithNotice: sum(s => s.cancelledWithNotice),
    enjoymentSum: sum(s => s.enjoymentSum), enjoymentN: sum(s => s.enjoymentN),
    blocks: sum(s => s.blocks), optOuts: sum(s => s.optOuts), adversarialAttempts: sum(s => s.adversarialAttempts),
    invariantViolations: sum(s => s.invariantViolations), errors: sum(s => s.errors),
    compatible: sum(s => s.compatible), unsafe: sum(s => s.unsafe), oracleJudged: sum(s => s.oracleJudged),
    edgesByType: sumMaps(statsList.map(s => s.edgesByType)),
  };
  const okEnv = parts.find(p => !p.state.env.error)?.state.env ?? first.env;
  const maxVersion = Math.max(...parts.map(p => p.state.version));
  const maxNow = Math.max(...parts.map(p => p.state.clock.now));
  const minStart = Math.min(...parts.map(p => p.state.clock.start));
  return {
    ...first,
    env: { ...okEnv, app: DEFAULT_APP },
    clock: { ...first.clock, now: maxNow, start: minStart },
    members: [...members.values()],
    edges: [...edges.values()],
    opportunities: [...opps.values()],
    feed: reindexedFeed,
    stats: mergedStats,
    engineRuns: [...runs.values()].sort((a, b) => a.at - b.at),
    requests: [...reqs.values()].sort((a, b) => b.openedAt - a.openedAt),
    version: maxVersion,
  };
}

function filterSafetyByDomains(info: SafetyInfo, members: readonly ObsMember[], opps: readonly ObsOpportunity[], domains: readonly DomainId[]): SafetyInfo {
  const allow = new Set(domains);
  const memberMap = new Map(members.map(m => [m.id, m]));
  const oppMap = new Map(opps.map(o => [o.id, o]));
  const okMember = (id: string) => { const m = memberMap.get(id); return m ? memberDomainsOf(m).some(d => allow.has(d)) : false; };
  return {
    ...info,
    cases: info.cases.filter(c => okMember(c.memberId)),
    watch: info.watch.filter(okMember),
    hold: info.hold.filter(okMember),
    minors: {
      members: info.minors.members.filter(okMember),
      unknownAge: info.minors.unknownAge.filter(okMember),
      inOpportunities: info.minors.inOpportunities.filter(x => {
        const o = oppMap.get(x.opportunityId);
        return o ? allow.has(oppDomainOf(o)) : okMember(x.memberId);
      }),
    },
    ...(info.reports ? {
      reports: info.reports.filter(r => {
        const o = r.opportunityId ? oppMap.get(r.opportunityId) : undefined;
        return o ? allow.has(oppDomainOf(o)) : okMember(r.subjectId);
      }),
    } : {}),
  };
}

function mergeSafety(infos: SafetyInfo[]): SafetyInfo {
  const cases = new Map<string, SafetyInfo["cases"][number]>();
  const watch = new Set<string>(), hold = new Set<string>();
  const minorMembers = new Set<string>(), unknownAge = new Set<string>();
  const inOpps = new Map<string, SafetyInfo["minors"]["inOpportunities"][number]>();
  const reports = new Map<string, NonNullable<SafetyInfo["reports"]>[number]>();
  let hasReports = false, canAct = false, canBan = false;
  for (const info of infos) {
    if (info.canAct) canAct = true;
    if (info.canBan) canBan = true;
    for (const c of info.cases) if (!cases.has(c.id)) cases.set(c.id, c);
    for (const id of info.watch) watch.add(id);
    for (const id of info.hold) hold.add(id);
    for (const id of info.minors.members) minorMembers.add(id);
    for (const id of info.minors.unknownAge) unknownAge.add(id);
    for (const x of info.minors.inOpportunities) inOpps.set(`${x.opportunityId}:${x.memberId}`, x);
    if (info.reports) {
      hasReports = true;
      for (const r of info.reports) if (!reports.has(r.id)) reports.set(r.id, r);
    }
  }
  return {
    cases: [...cases.values()],
    watch: [...watch],
    hold: [...hold],
    minors: { members: [...minorMembers], unknownAge: [...unknownAge], inOpportunities: [...inOpps.values()] },
    canAct,
    ...(hasReports ? { reports: [...reports.values()] } : {}),
    ...(canBan ? { canBan } : {}),
  };
}

const AUDIT_FIELDS = new Set(["oppId", "memberId", "promptId", "decision", "reason", "on", "speed", "ms", "action", "participants", "category", "swapOut", "revision", "secondsSpent", "auto", "city", "seed", "engine", "personas", "days", "network", "scenario", "mode", "maxCostUsd", "maxRequests", "id", "event", "stop", "timeAware", "judge", "responseMode"]);
const AUDIT_TEXTS = new Set(["text", "objective", "note", "why"]);
const auditValue = (v: unknown): unknown =>
  typeof v === "string" ? v.slice(0, 200) : typeof v === "number" || typeof v === "boolean" || v === null ? v
    : Array.isArray(v) ? v.slice(0, 20).filter(x => typeof x === "string").map(x => (x as string).slice(0, 200)) : undefined;

export function auditDetail(cmd: ControlCommand): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cmd)) {
    if (k === "explanations" && v && typeof v === "object") out.explanations = Object.keys(v).slice(0, 20).map(x => x.slice(0, 200));
    else if (AUDIT_TEXTS.has(k) && typeof v === "string") out[`${k}Length`] = v.length;
    else if (AUDIT_FIELDS.has(k)) { const x = auditValue(v); if (x !== undefined) out[k] = x; }
  }
  return out;
}

function resultRow(r: ControlResult): { ok: boolean; detail: Record<string, unknown> } {
  const outcome = r.code === SERVICE_TIMEOUT ? { outcome: "unknown" } : {};
  return { ok: r.ok, detail: { phase: "result", ...(r.code ? { code: r.code } : {}), ...outcome } };
}

function statusOf(r: ControlResult): number {
  if (r.ok) return 200;
  return r.code === SERVICE_TIMEOUT ? 504 : 409;
}

function checkSafety(a: SafetyAction | null): SafetyAction | string {
  if (!a || typeof a !== "object") return "a safety action is required";
  const note = typeof a.note === "string" ? a.note.trim().slice(0, 2000) : undefined;
  const id = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const needNote = () => (!note || note.length < PERSON_REASON_MIN ? `a note (at least ${PERSON_REASON_MIN} characters) is required` : undefined);
  switch (a.action) {
    case "lift": return id(a.memberId) ? { action: "lift", memberId: id(a.memberId)!, ...(note ? { note } : {}) } : "memberId is required";
    case "close": return id(a.caseId) ? { action: "close", caseId: id(a.caseId)!, ...(note ? { note } : {}) } : "caseId is required";
    case "hold": return !id(a.memberId) ? "memberId is required" : needNote() ?? { action: "hold", memberId: id(a.memberId)!, note: note!, ...(id(a.reportId) ? { reportId: id(a.reportId) } : {}) };
    case "ban":
      if (!id(a.memberId)) return "memberId is required";
      if (a.by !== "phone" && a.by !== "person") return "by must be phone or person";
      return needNote() ?? { action: "ban", memberId: id(a.memberId)!, by: a.by, note: note!, ...(id(a.reportId) ? { reportId: id(a.reportId) } : {}) };
    case "dismiss": return !id(a.reportId) ? "reportId is required" : needNote() ?? { action: "dismiss", reportId: id(a.reportId)!, note: note! };
    case "clear_minor": return !id(a.memberId) ? "memberId is required" : needNote() ?? { action: "clear_minor", memberId: id(a.memberId)!, note: note! };
    default: return "action must be lift, close, hold, ban, dismiss or clear_minor";
  }
}

if (import.meta.main) {
  const { values: a } = parseArgs({ options: {
    port: { type: "string", default: process.env.PORT ?? "4747" }, mode: { type: "string", default: "game" },
    seed: { type: "string", default: "1" }, personas: { type: "string", default: "0" }, engine: { type: "string", default: "engine-v1" },
    days: { type: "string", default: "60" }, "db-url": { type: "string" }, network: { type: "string", default: "consent" },
    city: { type: "string", default: "nyc" }, level: { type: "string" },
    "time-aware": { type: "boolean", default: false },
  } });
  if (a.city !== "all" && !isCity(a.city)) { console.error(`--city must be all or one of ${CITY_IDS.join(", ")}`); process.exit(1); }
  const obs = await createServer({
    port: Number(a.port), mode: a.mode as Mode,
    game: { seed: Number(a.seed), personas: Number(a.personas), engine: a.engine as GameOptions["engine"], days: Number(a.days), network: a.network as "consent" | "stub", city: a.city as City | "all", scenario: a.level ?? null, timeAware: a["time-aware"] },
    real: { url: a["db-url"] },
  });
  console.log(`The Network Observatory → ${obs.openUrl}  (mode: ${obs.mode()}${process.env.OBSERVATORY_REAL_ONLY === "1" ? ", real only" : ""})`);
}
