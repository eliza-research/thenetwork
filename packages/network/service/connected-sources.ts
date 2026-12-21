import { randomUUID } from "node:crypto";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { isDevLoopbackAllowed, isLoopbackHostname, type AppId } from "@thenetwork/core";
import { svcSign } from "@thenetwork/core/svc/svc-auth";
import { fold, isSensitiveTerm } from "@thenetwork/core";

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

export interface ConnectedSourcesServiceOptions {
  sql?: SQL;
  env?: Record<string, string | undefined>;
  now?: () => number;
  fetchImpl?: typeof fetch;
  onFactsAccepted?: (personId: string, app: AppId, acceptedIds: string[]) => Promise<void> | void;
}

const GOOGLE_INITIATE_PATH = "/api/internal/network/google/connect/initiate";
const GOOGLE_DISCONNECT_PATH = "/api/internal/network/google/connect/disconnect";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isMissingTable = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "42P01" || code === "42703";
};

const sensitive = (s: string) => (fold(s).match(/\p{L}+/gu) ?? []).some(isSensitiveTerm);
const valueClean = (s: unknown): s is string =>
  typeof s === "string"
  && s.trim().length >= 2
  && s.length <= 400
  && !/[\u0000-\u001f\u007f]/u.test(s)
  && !/(?:https?:\/\/|\b[^\s@]+@[^\s@]+\.[^\s@]+|\+?\d[\d ().-]{7,}\d)/u.test(s)
  && !sensitive(s);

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
      syncMode: isValidSyncMode(r.sync_mode) ? r.sync_mode : "manual_once",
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
            cloud_connection_id = coalesce(excluded.cloud_connection_id, platform.connected_sources.cloud_connection_id),
            scopes = excluded.scopes,
            sync_mode = excluded.sync_mode,
            status = excluded.status,
            updated_at = excluded.updated_at,
            last_synced_at = coalesce(excluded.last_synced_at, platform.connected_sources.last_synced_at),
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
    const syncMode: ConnectedSourceSyncMode = input.syncMode ?? "manual_once";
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
          // Deleting batches per app under FORCE RLS invokes platform.remove_suggestion_facts to purge derived facets.
          await this.sql.begin(async tx => {
            for (const a of ["ntwrk", "friendship", "love", "career"] as const) {
              await tx`select set_config('app.app_id', ${a}, true)`;
              await tx`delete from platform.profile_suggestion_batches where person_id = ${personId}::uuid and app_id = ${a}`;
            }
          });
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
    }
    if (!target) return false;
    const cloudOrigin = resolveCloudOrigin(this.env);
    if (cloudOrigin && target.provider === "google") {
      const phoneNumber = await this.resolvePhoneNumber(personId, e164);
      const body = JSON.stringify({
        personId,
        ...(phoneNumber ? { phoneNumber, e164: phoneNumber } : {}),
        cloudConnectionId: target.cloudConnectionId,
        connectionId: target.cloudConnectionId,
      });
      const secret = this.env.SERVICE_TURN_SECRET?.trim();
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
    return true;
  }

  async getSuggestionBatch(personId: string, app: AppId, batchId: string): Promise<WebSuggestionBatch | null> {
    if (!this.sql || !UUID_RE.test(batchId)) return null;
    const now = this.now();
    try {
      return await this.sql.begin(async tx => {
        await tx`select set_config('app.app_id', ${app}, true)`;
        const [b] = await tx<Record<string, unknown>[]>`
          select * from platform.profile_suggestion_batches
          where id = ${batchId}::uuid and person_id = ${personId}::uuid and app_id = ${app}`;
        if (!b) return null;
        if (new Date(b.expires_at as string | Date).getTime() <= now) {
          await tx`update platform.profile_suggestions set status = 'expired', value = null, tags = '{}' where batch_id = ${batchId}::uuid and status = 'proposed'`;
          return null;
        }
        const rows = await tx<Record<string, unknown>[]>`
          select id, source, observed_at, kind, value, tags, confidence, privacy_scope
          from platform.profile_suggestions
          where batch_id = ${batchId}::uuid and app_id = ${app} and status = 'proposed'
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
    const result = await this.sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${app}, true)`;
      const [b] = await tx<Record<string, unknown>[]>`
        select * from platform.profile_suggestion_batches
        where id = ${input.batchId}::uuid and person_id = ${personId}::uuid and app_id = ${app}
        for update`;
      if (!b) return { ok: false as const, error: "not_found" as const };
      if (new Date(b.expires_at as string | Date).getTime() <= now) {
        await tx`update platform.profile_suggestions set status = 'expired', value = null, tags = '{}' where batch_id = ${input.batchId}::uuid and status = 'proposed'`;
        return { ok: false as const, error: "not_found" as const };
      }
      if (Number(b.revision) !== input.revision) {
        return { ok: false as const, error: "conflict" as const };
      }
      const rows = await tx<Record<string, unknown>[]>`
        select * from platform.profile_suggestions
        where batch_id = ${input.batchId}::uuid and app_id = ${app}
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
              (${app}, ${factId}, ${String(b.member_id)}, ${String(s.kind)}, ${finalValue}, ${tx.array(finalTags, "TEXT")},
               ${finalScope}, 'inferred', ${String(s.source)}, ${Number(s.confidence)}, 'confirmed', ${validFrom}, ${observedAt})
            on conflict (id) do update set
              value = excluded.value, tags = excluded.tags, privacy_scope = excluded.privacy_scope,
              status = 'confirmed', valid_to = null, observed_at = excluded.observed_at
            where network.facets.app_id = ${app}`;
          await tx`update platform.profile_suggestions set status = 'accepted', fact_id = ${factId}, value = null, tags = '{}' where id = ${String(s.id)}::uuid`;
          accepted.push(String(s.id));
        } else {
          await tx`update platform.profile_suggestions set status = 'rejected', value = null, tags = '{}' where id = ${String(s.id)}::uuid`;
          rejected.push(String(s.id));
        }
      }
      await tx`update platform.profile_suggestion_batches set revision = revision + 1 where id = ${input.batchId}::uuid`;
      return { ok: true as const, accepted, rejected };
    });
    if (result.ok && result.accepted.length) {
      await Promise.resolve(this.onFactsAccepted?.(personId, app, result.accepted)).catch(() => {});
    }
    return result;
  }

  async erasePerson(personId: string): Promise<void> {
    for (const [key, rec] of this.memSources.entries()) {
      if (rec.personId === personId) this.memSources.delete(key);
    }
    if (this.sql) {
      try {
        await this.sql`delete from platform.connected_sources where person_id = ${personId}::uuid`;
      } catch (e) {
        if (!isMissingTable(e)) throw e;
      }
    }
  }
}
