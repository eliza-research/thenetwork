import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { fold, isDevLoopbackAllowed, isLoopbackHostname, isSensitiveTerm, publicAppId, type AppId } from "@thenetwork/core";
import { observedTimeAllowed } from "@thenetwork/core/rules/profileSuggestionReview";
import { svcSign, svcVerify } from "@thenetwork/core/svc/svc-auth";

export type ConnectedSourceProvider = "google" | "github" | "spotify" | "strava" | "discord" | "linkedin";
export type ConnectedSourceSyncMode = "manual_once" | "continuous_proposals" | "scheduling_freebusy";
export type ConnectedSourceStatus = "pending" | "connected" | "revoked" | "error";

export const GOOGLE_CONNECT_CAPABILITIES = [
  "google.calendar.read",
  "google.gmail.triage",
] as const;
export type GoogleConnectCapability = (typeof GOOGLE_CONNECT_CAPABILITIES)[number];

export const CONNECTED_SOURCE_SYNC_MODES: readonly ConnectedSourceSyncMode[] = [
  "manual_once",
  "continuous_proposals",
  "scheduling_freebusy",
];

export interface ConnectedSourceRecord {
  id: string;
  personId: string;
  provider: ConnectedSourceProvider;
  cloudConnectionId: string | null;
  scopes: string[];
  syncMode: ConnectedSourceSyncMode;
  status: ConnectedSourceStatus;
  createdAt: number;
  updatedAt: number;
  lastSyncedAt: number | null;
  revokedAt: number | null;
}

export interface PendingSuggestionBatchSummary {
  batchId: string;
  app: AppId;
  revision: number;
  expiresAt: number;
  pendingCount: number;
}

export interface WebSuggestionItem {
  id: string;
  source: "gmail" | "google_calendar";
  observedAt: number;
  kind: "interest" | "goal" | "availability_pattern";
  value: string;
  tags: string[];
  confidence: number;
  scope: "agent_private" | "matchable";
}

export interface WebSuggestionBatch {
  id: string;
  app: AppId;
  revision: number;
  expiresAt: number;
  windowStart: number;
  windowEnd: number;
  timezone: string;
  retainOnDisconnect: boolean;
  suggestions: WebSuggestionItem[];
}

export interface WebSuggestionDecision {
  suggestionId: string;
  action: "accept" | "reject";
  editedValue?: string;
  scope?: "agent_private" | "matchable";
}

export interface GoogleConnectStartInput {
  personId: string;
  e164?: string;
  app: AppId;
  siteOrigin: string;
  capabilities?: readonly GoogleConnectCapability[];
  syncMode?: ConnectedSourceSyncMode;
  returnPath?: string;
}

export type GoogleConnectStartResult =
  | { ok: true; source: ConnectedSourceRecord; url: string }
  | { ok: false; error: "google_connect_unavailable" | "invalid" };

export interface GoogleConnectCompleteInput {
  personId: string;
  e164?: string;
  app: AppId;
  connectionId?: string;
  timezone?: string;
}

export interface GoogleConnectSyncInput {
  personId: string;
  e164?: string;
  app: AppId;
  connectionId?: string;
  timezone?: string;
}

export type GoogleConnectSyncResult =
  | {
      ok: true;
      status: "connected";
      source: ConnectedSourceRecord;
      batchId: string | null;
      suggestionCount: number;
      scanError?: string;
    }
  | { ok: false; error: "invalid" | "not_connected" };

export interface ConnectedSourcesServiceOptions {
  sql?: SQL;
  env?: Record<string, string | undefined>;
  now?: () => number;
  fetchImpl?: typeof fetch;
  onFactsAccepted?: (personId: string, app: AppId, acceptedIds: string[]) => Promise<void> | void;
}

const GOOGLE_INITIATE_PATH = "/api/internal/network/google/connect/initiate";
const GOOGLE_DISCONNECT_PATH = "/api/internal/network/google/connect/disconnect";
const PROFILE_REVIEW_SOURCE_PATH = "/api/internal/network/profile-review-source";
const DEFAULT_SYNC_MODE: ConnectedSourceSyncMode = "continuous_proposals";
const APP_PRIORITY: readonly AppId[] = ["ntwrk", "friendship", "love", "career"];
const ALLOWED_SCAN_KINDS = ["interest", "goal", "availability_pattern"] as const;
const DEFAULT_SCAN_SOURCES = ["gmail", "google_calendar"] as const;
const SCAN_LOOKBACK_MS = 21 * 86_400_000;
const SCAN_LOOKAHEAD_MS = 7 * 86_400_000;
const DEFAULT_BATCH_RETENTION_MS = 86_400_000;
const CONTINUOUS_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SCAN_RETRY_BACKOFF_MS = 15 * 60 * 1000;
const MAX_STAGED_SUGGESTIONS = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_CLOUD_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const E164_RE = /^\+[1-9]\d{6,14}$/u;
const TAG_RE = /^[a-z][a-z0-9_:-]{0,79}$/u;

const isMissingTable = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703";
};

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const sensitive = (s: string) => (fold(s).match(/\p{L}+/gu) ?? []).some(isSensitiveTerm);
const valueClean = (s: unknown): s is string =>
  typeof s === "string"
  && s.trim().length >= 2
  && s.length <= 400
  && !/[\u0000-\u001f\u007f]/u.test(s)
  && !/(?:https?:\/\/|\b[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d ().-]{7,}\d)/u.test(s)
  && !sensitive(s);

const isAllowedScanKind = (value: unknown): value is WebSuggestionItem["kind"] =>
  value === "interest" || value === "goal" || value === "availability_pattern";

function validTimeZone(candidate: unknown): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 80) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: trimmed });
    return trimmed;
  } catch {
    return undefined;
  }
}

function resolveTimeZone(requested?: string, homeCity?: string | null): string {
  const explicit = validTimeZone(requested);
  if (explicit) return explicit;
  const city = (homeCity ?? "").trim().toLowerCase();
  if (city === "sf" || city === "la" || city === "seattle" || city === "portland" || city === "san_diego") {
    return "America/Los_Angeles";
  }
  if (city === "chicago" || city === "austin" || city === "dallas" || city === "houston") {
    return "America/Chicago";
  }
  if (city === "denver") return "America/Denver";
  if (city === "london") return "Europe/London";
  return "America/New_York";
}

export function isValidSyncMode(value: unknown): value is ConnectedSourceSyncMode {
  return typeof value === "string" && (CONNECTED_SOURCE_SYNC_MODES as readonly string[]).includes(value);
}

export function isValidGoogleCapability(value: unknown): value is GoogleConnectCapability {
  return typeof value === "string" && (GOOGLE_CONNECT_CAPABILITIES as readonly string[]).includes(value);
}

function resolveCloudOrigin(env: Record<string, string | undefined>): string | undefined {
  const raw = (env.NETWORK_CLOUD_DELIVERY_ORIGIN || env.NETWORK_CLOUD_AUTH_API_ORIGIN || "").trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const loopback = isLoopbackHostname(parsed.hostname);
    const protocolOk = loopback
      ? isDevLoopbackAllowed(env) && (parsed.protocol === "http:" || parsed.protocol === "https:")
      : parsed.protocol === "https:";
    if (!protocolOk || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export class ConnectedSourcesService {
  private readonly sql?: SQL;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly onFactsAccepted?: ConnectedSourcesServiceOptions["onFactsAccepted"];
  private readonly memSources = new Map<string, ConnectedSourceRecord>();
  private readonly lastBackgroundAttemptAt = new Map<string, number>();

  constructor(opts: ConnectedSourcesServiceOptions = {}) {
    this.sql = opts.sql;
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onFactsAccepted = opts.onFactsAccepted;
  }

  private memKey(personId: string, provider: ConnectedSourceProvider): string {
    return `${personId}:${provider}`;
  }

  private async resolvePhoneNumber(personId: string, provided?: string): Promise<string | undefined> {
    if (provided?.trim()) return provided.trim();
    if (!this.sql || !UUID_RE.test(personId)) return undefined;
    try {
      const [row] = await this.sql<{ e164: string }[]>`
        select e164 from platform.phone_identities
        where person_id = ${personId}::uuid and hold is null
        order by verified_at desc nulls last
        limit 1`;
      return row?.e164?.trim() || undefined;
    } catch (e) {
      if (isMissingTable(e)) return undefined;
      throw e;
    }
  }

  private mapRow(r: Record<string, unknown>): ConnectedSourceRecord {
    return {
      id: String(r.id),
      personId: String(r.person_id),
      provider: r.provider as ConnectedSourceProvider,
      cloudConnectionId: typeof r.cloud_connection_id === "string" ? r.cloud_connection_id : null,
      scopes: Array.isArray(r.scopes) ? r.scopes.filter((x): x is string => typeof x === "string") : [],
      syncMode: isValidSyncMode(r.sync_mode) ? r.sync_mode : DEFAULT_SYNC_MODE,
      status: (r.status as ConnectedSourceStatus) ?? "pending",
      createdAt: new Date(r.created_at as string | Date).getTime(),
      updatedAt: new Date(r.updated_at as string | Date).getTime(),
      lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at as string | Date).getTime() : null,
      revokedAt: r.revoked_at ? new Date(r.revoked_at as string | Date).getTime() : null,
    };
  }

  async listSources(personId: string): Promise<ConnectedSourceRecord[]> {
    if (this.sql) {
      try {
        const rows = await this.sql<Record<string, unknown>[]>`
          select id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                 created_at, updated_at, last_synced_at, revoked_at
          from platform.connected_sources
          where person_id = ${personId}::uuid and status <> 'revoked' and revoked_at is null
          order by created_at asc`;
        return rows.map(r => this.mapRow(r));
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    return [...this.memSources.values()]
      .filter(s => s.personId === personId && s.status !== "revoked" && s.revokedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async listPendingBatches(personId: string, app?: AppId): Promise<PendingSuggestionBatchSummary[]> {
    if (!this.sql) return [];
    const nowDate = new Date(this.now());
    const apps: readonly AppId[] = app ? [app] : ["ntwrk", "friendship", "love", "career"];
    try {
      return await this.sql.begin(async tx => {
        const out: PendingSuggestionBatchSummary[] = [];
        for (const a of apps) {
          await tx`select set_config('app.app_id', ${a}, true)`;
          const rows = await tx<{ id: string; app_id: AppId; revision: number; expires_at: Date; pending_count: number }[]>`
            select b.id, b.app_id, b.revision, b.expires_at, count(s.id)::int as pending_count
            from platform.profile_suggestion_batches b
            join platform.profile_suggestions s on s.batch_id = b.id and s.app_id = b.app_id and s.status = 'proposed'
            where b.person_id = ${personId}::uuid and b.app_id = ${a} and b.expires_at > ${nowDate}
            group by b.id, b.app_id, b.revision, b.expires_at
            order by b.created_at desc
            limit 10`;
          for (const r of rows) {
            out.push({
              batchId: r.id,
              app: r.app_id,
              revision: r.revision,
              expiresAt: new Date(r.expires_at).getTime(),
              pendingCount: r.pending_count,
            });
          }
        }
        return out;
      });
    } catch (e) {
      if (isMissingTable(e)) return [];
      throw e;
    }
  }

  async upsertSource(input: {
    personId: string;
    provider: ConnectedSourceProvider;
    cloudConnectionId?: string | null;
    scopes: readonly string[];
    syncMode: ConnectedSourceSyncMode;
    status: ConnectedSourceStatus;
    lastSyncedAt?: number | null;
  }): Promise<ConnectedSourceRecord> {
    const at = this.now();
    const nowDate = new Date(at);
    const id = randomUUID();
    const scopes = [...new Set(input.scopes)];
    if (this.sql) {
      try {
        const [row] = await this.sql<Record<string, unknown>[]>`
          insert into platform.connected_sources
            (id, person_id, provider, cloud_connection_id, scopes, sync_mode, status, created_at, updated_at, last_synced_at, revoked_at)
          values
            (${id}::uuid, ${input.personId}::uuid, ${input.provider}, ${input.cloudConnectionId ?? null},
             ${this.sql.array(scopes, "TEXT")}, ${input.syncMode}, ${input.status}, ${nowDate}, ${nowDate},
             ${input.lastSyncedAt ? new Date(input.lastSyncedAt) : null}, null)
          on conflict (person_id, provider) do update set
            cloud_connection_id = case
              when platform.connected_sources.revoked_at is not null then excluded.cloud_connection_id
              else coalesce(excluded.cloud_connection_id, platform.connected_sources.cloud_connection_id)
            end,
            scopes = excluded.scopes,
            sync_mode = excluded.sync_mode,
            status = excluded.status,
            updated_at = excluded.updated_at,
            last_synced_at = case
              when platform.connected_sources.revoked_at is not null then excluded.last_synced_at
              else coalesce(excluded.last_synced_at, platform.connected_sources.last_synced_at)
            end,
            revoked_at = null
          returning id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                    created_at, updated_at, last_synced_at, revoked_at`;
        if (row) return this.mapRow(row);
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    const key = this.memKey(input.personId, input.provider);
    const prev = this.memSources.get(key);
    const rec: ConnectedSourceRecord = {
      id: prev?.id ?? id,
      personId: input.personId,
      provider: input.provider,
      cloudConnectionId: input.cloudConnectionId ?? prev?.cloudConnectionId ?? null,
      scopes,
      syncMode: input.syncMode,
      status: input.status,
      createdAt: prev?.createdAt ?? at,
      updatedAt: at,
      lastSyncedAt: input.lastSyncedAt ?? prev?.lastSyncedAt ?? null,
      revokedAt: null,
    };
    this.memSources.set(key, rec);
    return rec;
  }

  async startGoogleConnect(input: GoogleConnectStartInput): Promise<GoogleConnectStartResult> {
    const capabilities: GoogleConnectCapability[] = input.capabilities?.length
      ? [...new Set(input.capabilities)]
      : [...GOOGLE_CONNECT_CAPABILITIES];
    const syncMode: ConnectedSourceSyncMode = input.syncMode ?? DEFAULT_SYNC_MODE;
    if (!capabilities.every(isValidGoogleCapability) || !isValidSyncMode(syncMode)) {
      return { ok: false, error: "invalid" };
    }
    const cloudOrigin = resolveCloudOrigin(this.env);
    if (!cloudOrigin) {
      return { ok: false, error: "google_connect_unavailable" };
    }
    const safeReturnPath = input.returnPath && /^\/[A-Za-z0-9/_-]{0,64}$/.test(input.returnPath)
      ? input.returnPath
      : "/connect";
    const redirectUrl = `${input.siteOrigin.replace(/\/+$/, "")}${safeReturnPath}?connected=google`;
    const phoneNumber = await this.resolvePhoneNumber(input.personId, input.e164);
    const body = JSON.stringify({
      side: "owner",
      purpose: "personal_google_context_v1",
      redirectUrl,
      capabilities,
      personId: input.personId,
      ...(phoneNumber ? { phoneNumber, e164: phoneNumber } : {}),
      app: input.app,
      syncMode,
    });
    const secret = this.env.SERVICE_TURN_SECRET?.trim();
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (secret) {
      const sig = await svcSign(secret, {
        method: "POST",
        path: GOOGLE_INITIATE_PATH,
        id: `google-connect:${randomUUID()}`,
        body,
        nowS: Math.floor(this.now() / 1000),
      });
      Object.assign(headers, sig);
    }
    let authUrl: string | undefined;
    let cloudConnectionId: string | null = null;
    try {
      const res = await this.fetchImpl(`${cloudOrigin}${GOOGLE_INITIATE_PATH}`, {
        method: "POST",
        headers,
        body,
        cache: "no-store",
        redirect: "error",
      });
      if (!res.ok) return { ok: false, error: "google_connect_unavailable" };
      const data = await res.json() as Record<string, unknown>;
      const candidate = typeof data.url === "string"
        ? data.url
        : typeof data.authUrl === "string"
          ? data.authUrl
          : typeof data.authorizationUrl === "string"
            ? data.authorizationUrl
            : undefined;
      if (!candidate) return { ok: false, error: "google_connect_unavailable" };
      const parsed = new URL(candidate);
      const loopback = isLoopbackHostname(parsed.hostname);
      if (parsed.protocol !== "https:" && !(loopback && isDevLoopbackAllowed(this.env) && parsed.protocol === "http:")) {
        return { ok: false, error: "google_connect_unavailable" };
      }
      authUrl = parsed.href;
      if (typeof data.connectionId === "string" && data.connectionId.trim()) {
        cloudConnectionId = data.connectionId.trim();
      }
    } catch {
      return { ok: false, error: "google_connect_unavailable" };
    }
    const source = await this.upsertSource({
      personId: input.personId,
      provider: "google",
      cloudConnectionId,
      scopes: capabilities,
      syncMode,
      status: "pending",
    });
    return { ok: true, source, url: authUrl };
  }

  private async getActiveSource(personId: string, provider: ConnectedSourceProvider): Promise<ConnectedSourceRecord | null> {
    const sources = await this.listSources(personId);
    return sources.find(s => s.provider === provider) ?? null;
  }

  private async resolveMemberForStaging(
    personId: string,
    preferredApp: AppId,
  ): Promise<{ app: AppId; memberId: string; homeCity: string | null } | null> {
    if (!this.sql || !UUID_RE.test(personId)) return null;
    const apps = [preferredApp, ...APP_PRIORITY.filter(a => a !== preferredApp)];
    try {
      return await this.sql.begin(async tx => {
        for (const candidateApp of apps) {
          await tx`select set_config('app.app_id', ${candidateApp}, true)`;
          const [row] = await tx<{ id: string; home_city: string | null }[]>`
            select n.id, n.home_city
            from network.members n
            join platform.memberships m on m.person_id = n.person_id and m.app_id = n.app_id
            where n.app_id = ${candidateApp}
              and n.person_id = ${personId}::uuid
              and n.account_status not in ('invited', 'removed')
              and not n.opted_out
              and m.state in ('active', 'onboarding')
              and m.review is null
            limit 1`;
          if (row) return { app: candidateApp, memberId: row.id, homeCity: row.home_city };
        }
        return null;
      });
    } catch (e) {
      if (isMissingTable(e)) return null;
      throw e;
    }
  }

  private async scanAndStageGoogleSuggestions(
    source: ConnectedSourceRecord,
    opts: { app: AppId; e164?: string; timezone?: string },
  ): Promise<{
    source: ConnectedSourceRecord;
    batchId: string | null;
    suggestionCount: number;
    scanError?: string;
    scannedConnectionId?: string;
  }> {
    const fail = (scanError: string) => ({ source, batchId: null, suggestionCount: 0, scanError });
    const cloudOrigin = resolveCloudOrigin(this.env);
    if (!cloudOrigin) return fail("google_connect_unavailable");
    const phoneNumber = await this.resolvePhoneNumber(source.personId, opts.e164);
    if (!phoneNumber || !E164_RE.test(phoneNumber)) return fail("missing_phone");

    const member = this.sql ? await this.resolveMemberForStaging(source.personId, opts.app) : null;
    if (this.sql && !member) return fail("member_not_found");
    const targetApp: AppId = member?.app ?? opts.app;
    const wireApp = publicAppId(targetApp);
    const timezone = resolveTimeZone(opts.timezone, member?.homeCity);

    const at = this.now();
    const requestNonce = randomUUID();
    const windowStart = at - SCAN_LOOKBACK_MS;
    const windowEnd = at + SCAN_LOOKAHEAD_MS;
    const validCloudConnId = source.cloudConnectionId && UUID_CLOUD_RE.test(source.cloudConnectionId)
      ? source.cloudConnectionId
      : undefined;

    const scanPayload = {
      version: 1 as const,
      action: "scan" as const,
      personId: source.personId,
      app: wireApp,
      phoneNumber,
      ...(validCloudConnId ? { connectionId: validCloudConnId } : {}),
      sources: [...DEFAULT_SCAN_SOURCES],
      windowStart,
      windowEnd,
      timezone,
      allowedKinds: [...ALLOWED_SCAN_KINDS],
      retainOnDisconnect: false,
      requestNonce,
    };
    const body = JSON.stringify(scanPayload);
    const requestSha256 = sha256Hex(body);
    const secret = this.env.SERVICE_TURN_SECRET?.trim();
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (secret) {
      const sig = await svcSign(secret, {
        method: "POST",
        path: PROFILE_REVIEW_SOURCE_PATH,
        id: `profile-scan:${requestNonce}`,
        body,
        nowS: Math.floor(at / 1000),
      });
      Object.assign(headers, sig);
    }

    let rawResBody: string;
    let res: Response;
    try {
      res = await this.fetchImpl(`${cloudOrigin}${PROFILE_REVIEW_SOURCE_PATH}`, {
        method: "POST",
        headers,
        body,
        cache: "no-store",
        redirect: "error",
      });
      if (!res.ok) {
        if (res.status === 403) return fail("source_authorization_denied");
        if (res.status === 400) return fail("scan_invalid_request");
        return fail("scan_unavailable");
      }
      rawResBody = await res.text();
    } catch {
      return fail("scan_unavailable");
    }

    const receivedAt = this.now();
    if (secret) {
      const verified = await svcVerify(secret, {
        method: "POST",
        path: PROFILE_REVIEW_SOURCE_PATH,
        headers: res.headers,
        body: rawResBody,
        nowS: Math.floor(receivedAt / 1000),
      });
      if (!verified.ok || verified.id !== `profile-scan:${requestNonce}:proof`) {
        return fail("scan_unverified");
      }
    }

    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawResBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("scan_invalid_response");
      data = parsed as Record<string, unknown>;
    } catch {
      return fail("scan_invalid_response");
    }

    const proposal = data.proposal && typeof data.proposal === "object" && !Array.isArray(data.proposal)
      ? (data.proposal as Record<string, unknown>)
      : null;
    if (
      data.version !== 1
      || data.purpose !== "network-profile-learning-scan-v1"
      || data.requestNonce !== requestNonce
      || data.requestSha256 !== requestSha256
      || data.personId !== source.personId
      || data.app !== wireApp
      || typeof data.userId !== "string" || !data.userId.trim()
      || typeof data.organizationId !== "string" || !data.organizationId.trim()
      || typeof data.chatId !== "string" || !data.chatId.trim()
      || typeof data.connectionId !== "string" || !data.connectionId.trim()
      || !proposal
      || !Array.isArray(proposal.suggestions)
    ) {
      return fail("scan_invalid_response");
    }

    const scannedConnectionId = data.connectionId.trim();
    const syncedAt = this.now();
    const updatedSource = await this.upsertSource({
      personId: source.personId,
      provider: "google",
      cloudConnectionId: scannedConnectionId,
      scopes: [...GOOGLE_CONNECT_CAPABILITIES],
      syncMode: DEFAULT_SYNC_MODE,
      status: "connected",
      lastSyncedAt: syncedAt,
    });

    const proposalWindowStart = typeof proposal.windowStart === "number" && Number.isSafeInteger(proposal.windowStart)
      ? proposal.windowStart
      : windowStart;
    const proposalWindowEnd = typeof proposal.windowEnd === "number" && Number.isSafeInteger(proposal.windowEnd)
      && proposal.windowEnd > proposalWindowStart
      ? proposal.windowEnd
      : Math.max(windowEnd, proposalWindowStart + 60_000);
    const proposalExpiresAt = typeof proposal.expiresAt === "number" && Number.isSafeInteger(proposal.expiresAt)
      && proposal.expiresAt > syncedAt
      ? proposal.expiresAt
      : syncedAt + DEFAULT_BATCH_RETENTION_MS;
    const proposalTimezone = validTimeZone(proposal.timezone) ?? timezone;
    const proposalAllowedKinds = Array.isArray(proposal.allowedKinds)
      ? proposal.allowedKinds.filter(isAllowedScanKind)
      : [];
    const allowedKinds = proposalAllowedKinds.length ? [...new Set(proposalAllowedKinds)] : [...ALLOWED_SCAN_KINDS];
    const retainOnDisconnect = typeof proposal.retainOnDisconnect === "boolean" ? proposal.retainOnDisconnect : false;
    const sourceAuthorizedAt = typeof data.issuedAt === "number" && Number.isSafeInteger(data.issuedAt)
      ? data.issuedAt
      : syncedAt;

    const sanitized: Array<{
      connectionId: string;
      source: "gmail" | "google_calendar";
      observedAt: number;
      kind: WebSuggestionItem["kind"];
      value: string;
      valueHash: string;
      dedupeKey: string;
      tags: string[];
      confidence: number;
      scope: "agent_private" | "matchable";
    }> = [];
    const seenKeys = new Set<string>();
    for (const raw of proposal.suggestions) {
      if (sanitized.length >= MAX_STAGED_SUGGESTIONS) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const itemSource = item.source;
      const itemKind = item.kind;
      const itemScope = item.scope;
      const itemObservedAt = item.observedAt;
      const itemConfidence = item.confidence;
      const itemConnId = typeof item.connectionId === "string" && item.connectionId.trim() && item.connectionId.trim().length <= 200
        ? item.connectionId.trim()
        : scannedConnectionId;
      if (
        (itemSource !== "gmail" && itemSource !== "google_calendar")
        || !isAllowedScanKind(itemKind)
        || !allowedKinds.includes(itemKind)
        || (itemScope !== "agent_private" && itemScope !== "matchable")
        || !valueClean(item.value)
        || typeof itemObservedAt !== "number"
        || !Number.isSafeInteger(itemObservedAt)
        || itemObservedAt < proposalWindowStart
        || itemObservedAt >= proposalWindowEnd
        || !observedTimeAllowed(itemSource === "google_calendar", itemObservedAt, syncedAt)
        || typeof itemConfidence !== "number"
        || !Number.isFinite(itemConfidence)
        || itemConfidence < 0
        || itemConfidence > 1
      ) {
        continue;
      }
      const rawTags = Array.isArray(item.tags) ? item.tags : [];
      const cleanTags = rawTags
        .filter((t): t is string => typeof t === "string" && TAG_RE.test(t) && !sensitive(t.replace(/[_:]/gu, " ")))
        .slice(0, 12);
      const trimmedValue = item.value.trim();
      const dedupeKey = `${itemKind}\u0000${fold(trimmedValue)}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      sanitized.push({
        connectionId: itemConnId,
        source: itemSource,
        observedAt: itemObservedAt,
        kind: itemKind,
        value: trimmedValue,
        valueHash: sha256Hex(trimmedValue),
        dedupeKey,
        tags: cleanTags,
        confidence: itemConfidence,
        scope: itemScope,
      });
    }

    if (!sanitized.length || !this.sql || !member) {
      return { source: updatedSource, batchId: null, suggestionCount: 0, scannedConnectionId };
    }

    try {
      const staged = await this.sql.begin(async tx => {
        await tx`select set_config('app.app_id', ${targetApp}, true)`;
        const existingFacets = await tx<{ kind: string; value: string }[]>`
          select kind, value from network.facets
          where app_id = ${targetApp} and member_id = ${member.memberId} and status = 'confirmed' and valid_to is null`;
        const existingFacetKeys = new Set(existingFacets.map(f => `${f.kind}\u0000${fold(f.value.trim())}`));

        const existingHashes = await tx<{ original_value_hash: string }[]>`
          select s.original_value_hash
          from platform.profile_suggestions s
          join platform.profile_suggestion_batches b on b.id = s.batch_id and b.app_id = s.app_id
          where b.app_id = ${targetApp}
            and b.person_id = ${source.personId}::uuid
            and b.expires_at > ${new Date(syncedAt)}
            and s.status in ('proposed', 'accepted', 'rejected')`;
        const seenHashes = new Set(existingHashes.map(r => r.original_value_hash));

        const fresh = sanitized.filter(s => !existingFacetKeys.has(s.dedupeKey) && !seenHashes.has(s.valueHash));
        if (!fresh.length) return { batchId: null, count: 0 };

        const batchId = randomUUID();
        const createdAtDate = new Date(syncedAt);
        const expiresAtDate = new Date(Math.max(proposalExpiresAt, syncedAt + 60_000));
        await tx`
          insert into platform.profile_suggestion_batches
            (id, app_id, person_id, member_id, user_id, organization_id, chat_id, revision,
             created_at, expires_at, window_start, window_end, timezone, allowed_kinds, retain_on_disconnect)
          values
            (${batchId}::uuid, ${targetApp}, ${source.personId}::uuid, ${member.memberId},
             ${data.userId as string}, ${data.organizationId as string}, ${data.chatId as string}, 1,
             ${createdAtDate}, ${expiresAtDate}, ${new Date(proposalWindowStart)}, ${new Date(proposalWindowEnd)},
             ${proposalTimezone}, ${tx.array(allowedKinds, "TEXT")}, ${retainOnDisconnect})`;
        for (const item of fresh) {
          const suggestionId = randomUUID();
          const factId = `source-suggestion:${suggestionId}`;
          const observedAtDate = new Date(item.observedAt);
          const validFromDate = new Date(Math.min(item.observedAt, syncedAt));
          await tx`
            insert into network.facets
              (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
            values
              (${targetApp}, ${factId}, ${member.memberId}, ${item.kind}, ${item.value}, ${tx.array(item.tags, "TEXT")},
               ${item.scope}, 'inferred', ${item.source}, ${item.confidence}, 'confirmed', ${validFromDate}, ${observedAtDate})`;
          await tx`
            insert into platform.profile_suggestions
              (id, batch_id, app_id, connection_id, source, observed_at, source_authorized_at,
               kind, confidence, value, tags, original_value_hash, privacy_scope, status, fact_id)
            values
              (${suggestionId}::uuid, ${batchId}::uuid, ${targetApp}, ${item.connectionId}, ${item.source},
               ${observedAtDate}, ${new Date(sourceAuthorizedAt)}, ${item.kind}, ${item.confidence},
               null, '{}'::text[], ${item.valueHash}, ${item.scope}, 'accepted', ${factId})`;
        }
        return { batchId, count: fresh.length };
      });
      return {
        source: updatedSource,
        batchId: staged.batchId,
        suggestionCount: staged.count,
        scannedConnectionId,
      };
    } catch (e) {
      if (isMissingTable(e)) {
        return { source: updatedSource, batchId: null, suggestionCount: 0, scannedConnectionId };
      }
      return {
        source: updatedSource,
        batchId: null,
        suggestionCount: 0,
        scanError: "stage_failed",
        scannedConnectionId,
      };
    }
  }

  async completeGoogleConnect(input: GoogleConnectCompleteInput): Promise<GoogleConnectSyncResult> {
    if (!UUID_RE.test(input.personId)) return { ok: false, error: "invalid" };
    let validatedConnId: string | undefined;
    if (input.connectionId !== undefined) {
      const trimmed = input.connectionId.trim();
      if (!UUID_RE.test(trimmed)) return { ok: false, error: "invalid" };
      validatedConnId = trimmed;
    }
    const existing = await this.getActiveSource(input.personId, "google");
    const connectedSource = await this.upsertSource({
      personId: input.personId,
      provider: "google",
      cloudConnectionId: validatedConnId ?? existing?.cloudConnectionId ?? null,
      scopes: [...GOOGLE_CONNECT_CAPABILITIES],
      syncMode: DEFAULT_SYNC_MODE,
      status: "connected",
    });
    const scan = await this.scanAndStageGoogleSuggestions(connectedSource, {
      app: input.app,
      e164: input.e164,
      timezone: input.timezone,
    });
    return {
      ok: true,
      status: "connected",
      source: scan.source,
      batchId: scan.batchId,
      suggestionCount: scan.suggestionCount,
      ...(scan.scanError ? { scanError: scan.scanError } : {}),
    };
  }

  async syncGoogleConnect(input: GoogleConnectSyncInput): Promise<GoogleConnectSyncResult> {
    if (!UUID_RE.test(input.personId)) return { ok: false, error: "invalid" };
    if (input.connectionId !== undefined) {
      return this.completeGoogleConnect(input);
    }
    const existing = await this.getActiveSource(input.personId, "google");
    if (!existing) return { ok: false, error: "not_connected" };
    const scan = await this.scanAndStageGoogleSuggestions(existing, {
      app: input.app,
      e164: input.e164,
      timezone: input.timezone,
    });
    if (existing.status !== "connected" && scan.scanError) {
      return { ok: false, error: "not_connected" };
    }
    return {
      ok: true,
      status: "connected",
      source: scan.source,
      batchId: scan.batchId,
      suggestionCount: scan.suggestionCount,
      ...(scan.scanError ? { scanError: scan.scanError } : {}),
    };
  }

  async refreshDueContinuousGoogleSources(opts?: {
    limit?: number;
    minIntervalMs?: number;
  }): Promise<{ scanned: number; staged: number }> {
    if (!this.sql || !resolveCloudOrigin(this.env) || !this.env.SERVICE_TURN_SECRET?.trim()) {
      return { scanned: 0, staged: 0 };
    }
    const at = this.now();
    const limit = Math.max(1, Math.min(opts?.limit ?? 5, 25));
    const minIntervalMs = opts?.minIntervalMs ?? CONTINUOUS_REFRESH_INTERVAL_MS;
    const cutoff = new Date(at - minIntervalMs);
    const backoffPersonIds: string[] = [];
    for (const [personId, lastAttempt] of this.lastBackgroundAttemptAt.entries()) {
      if (at - lastAttempt >= SCAN_RETRY_BACKOFF_MS) {
        this.lastBackgroundAttemptAt.delete(personId);
      } else {
        backoffPersonIds.push(personId);
      }
    }
    let rows: Record<string, unknown>[];
    try {
      rows = backoffPersonIds.length > 0
        ? await this.sql<Record<string, unknown>[]>`
          select id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                 created_at, updated_at, last_synced_at, revoked_at
          from platform.connected_sources
          where provider = 'google'
            and status = 'connected'
            and revoked_at is null
            and sync_mode = 'continuous_proposals'
            and (last_synced_at is null or last_synced_at <= ${cutoff})
            and not (person_id::text = any(${this.sql.array(backoffPersonIds, "TEXT")}))
          order by last_synced_at asc nulls first
          limit ${limit}`
        : await this.sql<Record<string, unknown>[]>`
          select id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                 created_at, updated_at, last_synced_at, revoked_at
          from platform.connected_sources
          where provider = 'google'
            and status = 'connected'
            and revoked_at is null
            and sync_mode = 'continuous_proposals'
            and (last_synced_at is null or last_synced_at <= ${cutoff})
          order by last_synced_at asc nulls first
          limit ${limit}`;
    } catch (e) {
      if (isMissingTable(e)) return { scanned: 0, staged: 0 };
      throw e;
    }
    let scanned = 0;
    let staged = 0;
    for (const row of rows) {
      const source = this.mapRow(row);
      const lastAttempt = this.lastBackgroundAttemptAt.get(source.personId);
      if (lastAttempt !== undefined && at - lastAttempt < SCAN_RETRY_BACKOFF_MS) continue;
      this.lastBackgroundAttemptAt.set(source.personId, at);
      const res = await this.scanAndStageGoogleSuggestions(source, { app: "ntwrk" });
      if (res.scanError === "source_authorization_denied") {
        await this.markSourceRevokedLocally(source.personId, source.id, at);
        this.lastBackgroundAttemptAt.delete(source.personId);
      } else if (!res.scanError) {
        this.lastBackgroundAttemptAt.delete(source.personId);
      }
      scanned += 1;
      staged += res.suggestionCount;
    }
    return { scanned, staged };
  }

  private async markSourceRevokedLocally(personId: string, sourceId: string, at: number): Promise<void> {
    const nowDate = new Date(at);
    if (this.sql && UUID_RE.test(personId) && UUID_RE.test(sourceId)) {
      try {
        await this.sql`
          update platform.connected_sources
          set status = 'revoked', revoked_at = ${nowDate}, updated_at = ${nowDate}
          where id = ${sourceId}::uuid and person_id = ${personId}::uuid and revoked_at is null`;
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    for (const [key, rec] of this.memSources.entries()) {
      if (rec.id === sourceId && rec.personId === personId && rec.revokedAt === null) {
        this.memSources.set(key, { ...rec, status: "revoked", revokedAt: at, updatedAt: at });
      }
    }
  }

  private async purgeDerivedSuggestionBatches(personId: string): Promise<void> {
    if (!this.sql || !UUID_RE.test(personId)) return;
    // Deleting batches per app under FORCE RLS invokes platform.remove_suggestion_facts to purge derived facets.
    await this.sql.begin(async tx => {
      for (const a of ["ntwrk", "friendship", "love", "career"] as const) {
        await tx`select set_config('app.app_id', ${a}, true)`;
        await tx`delete from platform.profile_suggestion_batches where person_id = ${personId}::uuid and app_id = ${a}`;
      }
    });
  }

  private async notifyCloudGoogleDisconnect(
    targets: readonly ConnectedSourceRecord[],
    personId: string,
    at: number,
    e164?: string,
    preResolvedPhone?: string,
  ): Promise<void> {
    const cloudOrigin = resolveCloudOrigin(this.env);
    if (!cloudOrigin) return;
    const googleTargets = targets.filter(t => t.provider === "google");
    if (!googleTargets.length) return;
    const phoneNumber = preResolvedPhone ?? (await this.resolvePhoneNumber(personId, e164));
    const secret = this.env.SERVICE_TURN_SECRET?.trim();
    for (const target of googleTargets) {
      const body = JSON.stringify({
        personId,
        ...(phoneNumber ? { phoneNumber, e164: phoneNumber } : {}),
        cloudConnectionId: target.cloudConnectionId,
        connectionId: target.cloudConnectionId,
      });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (secret) {
        const sig = await svcSign(secret, {
          method: "POST",
          path: GOOGLE_DISCONNECT_PATH,
          id: `google-disconnect:${randomUUID()}`,
          body,
          nowS: Math.floor(at / 1000),
        });
        Object.assign(headers, sig);
      }
      await this.fetchImpl(`${cloudOrigin}${GOOGLE_DISCONNECT_PATH}`, {
        method: "POST",
        headers,
        body,
        cache: "no-store",
      }).catch(() => undefined);
    }
  }

  async updateSyncMode(personId: string, sourceId: string, syncMode: ConnectedSourceSyncMode): Promise<ConnectedSourceRecord | null> {
    if (!UUID_RE.test(sourceId) || !isValidSyncMode(syncMode)) return null;
    const at = this.now();
    if (this.sql) {
      try {
        const [row] = await this.sql<Record<string, unknown>[]>`
          update platform.connected_sources
          set sync_mode = ${syncMode}, updated_at = ${new Date(at)}
          where id = ${sourceId}::uuid and person_id = ${personId}::uuid and revoked_at is null
          returning id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                    created_at, updated_at, last_synced_at, revoked_at`;
        return row ? this.mapRow(row) : null;
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    for (const [key, rec] of this.memSources.entries()) {
      if (rec.id === sourceId && rec.personId === personId && rec.revokedAt === null) {
        const updated = { ...rec, syncMode, updatedAt: at };
        this.memSources.set(key, updated);
        return updated;
      }
    }
    return null;
  }

  async disconnectSource(personId: string, sourceId: string, purgeDerived = true, e164?: string): Promise<boolean> {
    if (!UUID_RE.test(sourceId)) return false;
    const at = this.now();
    const nowDate = new Date(at);
    let target: ConnectedSourceRecord | null = null;
    if (this.sql) {
      try {
        const [row] = await this.sql<Record<string, unknown>[]>`
          update platform.connected_sources
          set status = 'revoked', revoked_at = ${nowDate}, updated_at = ${nowDate}
          where id = ${sourceId}::uuid and person_id = ${personId}::uuid and revoked_at is null
          returning id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                    created_at, updated_at, last_synced_at, revoked_at`;
        if (row) target = this.mapRow(row);
        if (target && purgeDerived) {
          await this.purgeDerivedSuggestionBatches(personId);
        }
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    if (!target) {
      for (const [key, rec] of this.memSources.entries()) {
        if (rec.id === sourceId && rec.personId === personId && rec.revokedAt === null) {
          target = { ...rec, status: "revoked", revokedAt: at, updatedAt: at };
          this.memSources.set(key, target);
          break;
        }
      }
    } else {
      for (const [key, rec] of this.memSources.entries()) {
        if (rec.id === sourceId && rec.personId === personId && rec.revokedAt === null) {
          this.memSources.set(key, { ...rec, status: "revoked", revokedAt: at, updatedAt: at });
        }
      }
    }
    if (!target) return false;
    this.lastBackgroundAttemptAt.delete(personId);
    await this.notifyCloudGoogleDisconnect([target], personId, at, e164);
    return true;
  }

  async revokeAllForPerson(
    personId: string,
    opts?: { purgeDerived?: boolean; e164?: string },
  ): Promise<number> {
    const at = this.now();
    const nowDate = new Date(at);
    const purgeDerived = opts?.purgeDerived ?? true;
    const revokedById = new Map<string, ConnectedSourceRecord>();
    this.lastBackgroundAttemptAt.delete(personId);
    if (this.sql && UUID_RE.test(personId)) {
      try {
        const rows = await this.sql<Record<string, unknown>[]>`
          update platform.connected_sources
          set status = 'revoked', revoked_at = ${nowDate}, updated_at = ${nowDate}
          where person_id = ${personId}::uuid and revoked_at is null
          returning id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                    created_at, updated_at, last_synced_at, revoked_at`;
        for (const row of rows) {
          const rec = this.mapRow(row);
          revokedById.set(rec.id, rec);
        }
        if (purgeDerived) {
          await this.purgeDerivedSuggestionBatches(personId);
        }
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    for (const [key, rec] of this.memSources.entries()) {
      if (rec.personId === personId && rec.revokedAt === null) {
        const updated = { ...rec, status: "revoked" as const, revokedAt: at, updatedAt: at };
        this.memSources.set(key, updated);
        if (!revokedById.has(updated.id)) revokedById.set(updated.id, updated);
      }
    }
    const revoked = [...revokedById.values()];
    if (revoked.length) {
      await this.notifyCloudGoogleDisconnect(revoked, personId, at, opts?.e164);
    }
    return revoked.length;
  }

  async getSuggestionBatch(personId: string, app: AppId, batchId: string): Promise<WebSuggestionBatch | null> {
    if (!this.sql || !UUID_RE.test(batchId)) return null;
    const now = this.now();
    const apps = [app, ...APP_PRIORITY.filter(a => a !== app)];
    try {
      return await this.sql.begin(async tx => {
        for (const candidateApp of apps) {
          await tx`select set_config('app.app_id', ${candidateApp}, true)`;
          const [b] = await tx<Record<string, unknown>[]>`
            select * from platform.profile_suggestion_batches
            where id = ${batchId}::uuid and person_id = ${personId}::uuid and app_id = ${candidateApp}`;
          if (!b) continue;
          if (new Date(b.expires_at as string | Date).getTime() <= now) {
            await tx`update platform.profile_suggestions set status = 'expired', value = null, tags = '{}' where batch_id = ${batchId}::uuid and status = 'proposed'`;
            return null;
          }
          const rows = await tx<Record<string, unknown>[]>`
            select id, source, observed_at, kind, value, tags, confidence, privacy_scope
            from platform.profile_suggestions
            where batch_id = ${batchId}::uuid and app_id = ${candidateApp} and status = 'proposed'
            order by id`;
          return {
            id: String(b.id),
            app: b.app_id as AppId,
            revision: Number(b.revision),
            expiresAt: new Date(b.expires_at as string | Date).getTime(),
            windowStart: new Date(b.window_start as string | Date).getTime(),
            windowEnd: new Date(b.window_end as string | Date).getTime(),
            timezone: String(b.timezone),
            retainOnDisconnect: Boolean(b.retain_on_disconnect),
            suggestions: rows.map(r => ({
              id: String(r.id),
              source: r.source as "gmail" | "google_calendar",
              observedAt: new Date(r.observed_at as string | Date).getTime(),
              kind: r.kind as "interest" | "goal" | "availability_pattern",
              value: String(r.value),
              tags: Array.isArray(r.tags) ? r.tags.filter((x): x is string => typeof x === "string") : [],
              confidence: Number(r.confidence),
              scope: r.privacy_scope as "agent_private" | "matchable",
            })),
          };
        }
        return null;
      });
    } catch (e) {
      if (isMissingTable(e)) return null;
      throw e;
    }
  }

  async decideSuggestionBatch(
    personId: string,
    app: AppId,
    input: { batchId: string; revision: number; decisions: WebSuggestionDecision[] },
  ): Promise<{ ok: true; accepted: string[]; rejected: string[] } | { ok: false; error: "not_found" | "conflict" | "invalid" }> {
    if (!this.sql || !UUID_RE.test(input.batchId) || !Number.isSafeInteger(input.revision) || !input.decisions.length) {
      return { ok: false, error: "invalid" };
    }
    const seenIds = new Set<string>();
    for (const d of input.decisions) {
      if (!UUID_RE.test(d.suggestionId) || seenIds.has(d.suggestionId)) return { ok: false, error: "invalid" };
      seenIds.add(d.suggestionId);
      if (d.action !== "accept" && d.action !== "reject") return { ok: false, error: "invalid" };
      if (d.editedValue !== undefined && (d.action !== "accept" || !valueClean(d.editedValue))) return { ok: false, error: "invalid" };
      if (d.scope !== undefined && d.scope !== "agent_private" && d.scope !== "matchable") return { ok: false, error: "invalid" };
    }
    const now = this.now();
    const apps = [app, ...APP_PRIORITY.filter(a => a !== app)];
    const result = await this.sql.begin(async tx => {
      let targetApp: AppId | null = null;
      let b: Record<string, unknown> | undefined;
      for (const candidateApp of apps) {
        await tx`select set_config('app.app_id', ${candidateApp}, true)`;
        const [found] = await tx<Record<string, unknown>[]>`
          select * from platform.profile_suggestion_batches
          where id = ${input.batchId}::uuid and person_id = ${personId}::uuid and app_id = ${candidateApp}
          for update`;
        if (found) {
          targetApp = candidateApp;
          b = found;
          break;
        }
      }
      if (!b || !targetApp) return { ok: false as const, error: "not_found" as const };
      if (new Date(b.expires_at as string | Date).getTime() <= now) {
        await tx`update platform.profile_suggestions set status = 'expired', value = null, tags = '{}' where batch_id = ${input.batchId}::uuid and status = 'proposed'`;
        return { ok: false as const, error: "not_found" as const };
      }
      if (Number(b.revision) !== input.revision) {
        return { ok: false as const, error: "conflict" as const };
      }
      const rows = await tx<Record<string, unknown>[]>`
        select * from platform.profile_suggestions
        where batch_id = ${input.batchId}::uuid and app_id = ${targetApp}
        order by id for update`;
      const byId = new Map(rows.map(r => [String(r.id), r]));
      const accepted: string[] = [];
      const rejected: string[] = [];
      for (const d of input.decisions) {
        const s = byId.get(d.suggestionId);
        if (!s || s.status !== "proposed") return { ok: false as const, error: "invalid" as const };
        if (d.action === "accept") {
          const finalValue = (d.editedValue ?? String(s.value)).trim();
          const finalScope = d.scope ?? (s.privacy_scope as "agent_private" | "matchable");
          const finalTags = d.editedValue !== undefined
            ? []
            : (Array.isArray(s.tags) ? s.tags.filter((x): x is string => typeof x === "string") : []);
          const factId = `source-suggestion:${String(s.id)}`;
          const observedAt = new Date(s.observed_at as string | Date);
          const validFrom = new Date(Math.min(observedAt.getTime(), now));
          await tx`insert into network.facets
              (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
            values
              (${targetApp}, ${factId}, ${String(b.member_id)}, ${String(s.kind)}, ${finalValue}, ${tx.array(finalTags, "TEXT")},
               ${finalScope}, 'inferred', ${String(s.source)}, ${Number(s.confidence)}, 'confirmed', ${validFrom}, ${observedAt})
            on conflict (id) do update set
              value = excluded.value, tags = excluded.tags, privacy_scope = excluded.privacy_scope,
              status = 'confirmed', valid_to = null, observed_at = excluded.observed_at
            where network.facets.app_id = ${targetApp}`;
          await tx`update platform.profile_suggestions set status = 'accepted', fact_id = ${factId}, value = null, tags = '{}' where id = ${String(s.id)}::uuid`;
          accepted.push(String(s.id));
        } else {
          await tx`update platform.profile_suggestions set status = 'rejected', value = null, tags = '{}' where id = ${String(s.id)}::uuid`;
          rejected.push(String(s.id));
        }
      }
      await tx`update platform.profile_suggestion_batches set revision = revision + 1 where id = ${input.batchId}::uuid`;
      return { ok: true as const, app: targetApp, accepted, rejected };
    });
    if (result.ok && result.accepted.length) {
      await Promise.resolve(this.onFactsAccepted?.(personId, result.app, result.accepted)).catch(() => {});
    }
    return result.ok ? { ok: true, accepted: result.accepted, rejected: result.rejected } : result;
  }

  async erasePerson(personId: string, e164?: string): Promise<void> {
    const at = this.now();
    this.lastBackgroundAttemptAt.delete(personId);
    const activeById = new Map<string, ConnectedSourceRecord>();
    for (const [key, rec] of this.memSources.entries()) {
      if (rec.personId === personId) {
        if (rec.revokedAt === null) activeById.set(rec.id, rec);
        this.memSources.delete(key);
      }
    }
    let preResolvedPhone: string | undefined;
    if (this.sql && UUID_RE.test(personId)) {
      try {
        const rows = await this.sql<Record<string, unknown>[]>`
          select id, person_id, provider, cloud_connection_id, scopes, sync_mode, status,
                 created_at, updated_at, last_synced_at, revoked_at
          from platform.connected_sources
          where person_id = ${personId}::uuid and revoked_at is null`;
        for (const row of rows) {
          const rec = this.mapRow(row);
          activeById.set(rec.id, rec);
        }
        if ([...activeById.values()].some(r => r.provider === "google")) {
          preResolvedPhone = await this.resolvePhoneNumber(personId, e164);
        }
        await this.purgeDerivedSuggestionBatches(personId);
        await this.sql`delete from platform.connected_sources where person_id = ${personId}::uuid`;
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
    const active = [...activeById.values()];
    if (active.length) {
      await this.notifyCloudGoogleDisconnect(active, personId, at, e164, preResolvedPhone);
    }
  }
}
