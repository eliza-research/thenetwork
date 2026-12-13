import {
  canBeMatched,
  DAY,
  externalAttributionLabel,
  externalDailyMemberCap,
  externalDefaultMinInNetwork,
  externalDefaultWaitHours,
  externalWeeklyMemberCap,
  externalFallbackTriggered,
  externalRecAllowedForAge,
  externalRecAllowedInApp,
  HOUR,
  type AppId,
  type City,
  type Clock,
  type ExternalRecAction,
  type ExternalRecDomain,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type ExternalRecommendation,
  type MemberId,
} from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { externalFallbackBudgetAllowed } from "../../core/src/generated/externalFallback.ts";
import { presenceWindowContains, presenceWindowCovers, type PresenceWindow } from "../../core/src/generated/travelPresence.ts";
import { devShortcutsAllowed, isProduction, platformEnv } from "../../platform/src/env.ts";
import {
  CompositeExternalRecProvider,
  createCareerExternalProviders,
  EventbriteEventsProvider,
  LocalExchangeDeepLinkProvider,
  LumaEventsProvider,
  MeetupEventsProvider,
  MunicipalOpenDataProvider,
  PartifulMemberEventsProvider,
  SimulatedExternalProvider,
  SinglesCuratedEventsProvider,
  type ExternalRecProvider,
} from "../../platform/src/external-recs/index.ts";

export class SimulatedExternalProviderForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulatedExternalProviderForbiddenError";
  }
}

/**
 * Fail-closed guard governing whether synthetic `SimulatedExternalProvider` recommendations
 * may be instantiated. Always refused in `production` / `staging` or when `NODE_ENV=production`,
 * and refused when environment is undeclared unless `SIMULATION_MODE=1`.
 */
export function isSimulatedExternalProviderAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (isProduction(env)) return false;
  const pEnv = platformEnv(env);
  if (pEnv === "staging") return false;
  if (pEnv === "dev") return true;
  return env.SIMULATION_MODE === "1" || devShortcutsAllowed(env);
}

export interface FallbackProviderConfig {
  readonly clock: Clock;
  readonly sql?: SQL | null;
  readonly env?: Record<string, string | undefined>;
  readonly allowLiveNetwork?: boolean;
  readonly providers?: readonly ExternalRecProvider[];
}

export function createDefaultExternalRecProvider(cfg: FallbackProviderConfig): CompositeExternalRecProvider {
  const effectiveEnv = cfg.env ?? process.env;
  const allowLiveNetwork = cfg.allowLiveNetwork ?? false;
  const simulatedAllowed = isSimulatedExternalProviderAllowed(effectiveEnv);
  if (cfg.providers) {
    const hasSimulated = cfg.providers.some(
      (provider) => provider instanceof SimulatedExternalProvider || provider.id === "simulated",
    );
    if (hasSimulated && !simulatedAllowed) {
      throw new SimulatedExternalProviderForbiddenError(
        `Refusing to use SimulatedExternalProvider outside dev/simulation mode (PLATFORM_ENV=${effectiveEnv.PLATFORM_ENV ?? "undeclared"}, NODE_ENV=${effectiveEnv.NODE_ENV ?? "undeclared"}). Set NETWORK_EXTERNAL_FALLBACK_LIVE=1 to use real external providers.`,
      );
    }
  } else if (!allowLiveNetwork && !simulatedAllowed) {
    throw new SimulatedExternalProviderForbiddenError(
      `Refusing to instantiate SimulatedExternalProvider outside dev/simulation mode (PLATFORM_ENV=${effectiveEnv.PLATFORM_ENV ?? "undeclared"}, NODE_ENV=${effectiveEnv.NODE_ENV ?? "undeclared"}). Set NETWORK_EXTERNAL_FALLBACK_LIVE=1 to enable live external providers.`,
    );
  }
  const providers: ExternalRecProvider[] = cfg.providers
    ? [...cfg.providers]
    : allowLiveNetwork
      ? [
          new MunicipalOpenDataProvider(),
          new MeetupEventsProvider(),
          new LumaEventsProvider(),
          new EventbriteEventsProvider(),
          new PartifulMemberEventsProvider(),
          new LocalExchangeDeepLinkProvider(),
          new SinglesCuratedEventsProvider(),
          ...createCareerExternalProviders(),
        ]
      : [new SimulatedExternalProvider()];
  return new CompositeExternalRecProvider({
    clock: cfg.clock,
    providers,
    sql: cfg.sql ?? null,
    env: cfg.env ?? {},
    allowLiveNetwork,
  });
}

export interface ExternalFallbackTriggerInput {
  readonly inNetworkCount: number;
  readonly hoursWaited: number;
  readonly minInNetwork?: number;
  readonly waitHours?: number;
  readonly memberRequested?: boolean;
}

export interface ExternalFallbackFetchInput {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly memberAge: number;
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind?: ExternalRecKind;
  readonly candidateTags: readonly string[];
  readonly category?: string;
  readonly limit?: number;
  readonly inNetworkCount: number;
  readonly hoursWaited: number;
  readonly memberRequested?: boolean;
  readonly memberName?: string;
  readonly memberPhone?: string;
  readonly memberEmail?: string;
  readonly memberNeighborhood?: string;
  readonly privateFacts?: readonly string[];
  readonly excludedEmployers?: readonly string[];
  readonly redLines?: {
    readonly strictSober?: boolean;
    readonly nonDrinker?: boolean;
    readonly lowWalking?: boolean;
    readonly lowNoise?: boolean;
    readonly daytimeOnly?: boolean;
  };
  readonly requestedWindow?: PresenceWindow;
  readonly availability?: readonly PresenceWindow[];
  readonly maxBudgetCents?: number;
  readonly replay?: boolean;
  readonly replayReceivedAt?: number;
  readonly offset?: number;
}

export interface ExternalFallbackResult {
  readonly triggered: boolean;
  readonly blockedReason?: string;
  readonly recs: readonly ExternalRecommendation[];
  readonly publicLinks: readonly string[];
  readonly body?: string;
}

export interface ExternalFeedbackRecordInput {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly memberAge: number;
  readonly recId: string;
  readonly provider: ExternalRecProviderId;
  readonly domain: ExternalRecDomain;
  readonly city: City;
  readonly tags?: readonly string[];
  readonly action: ExternalRecAction;
  readonly simHashHex?: string;
  readonly now?: number;
}

export interface SupplyGapPocketSignal {
  readonly appId?: AppId;
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly tags: readonly string[];
  readonly distinctAdults: number;
  readonly engagementCount: number;
  readonly explicitColdStart?: boolean;
  readonly observedAt: number;
}

function desireLaneForSupplyGap(appId: AppId | undefined, domain: ExternalRecDomain): string {
  if (domain === "dating" || appId === "slop") return "soulmate_dating";
  if (domain === "business" || appId === "peon") return "money_work";
  if (domain === "exchange") return "local_services";
  if (appId === "ntwrk") return "elite_serendipity";
  return "ideal_friends";
}

/**
 * Persists an anonymized adult-only k>=5 (or explicit cold-start) supply-gap pocket into
 * marketing.supply_gap_signals when the marketing schema is installed. Never stores member IDs or PII.
 */
export async function recordSupplyGapSignalToMarketing(
  tx: SQL | null,
  signal: SupplyGapPocketSignal,
): Promise<boolean> {
  if (!tx) return false;
  const distinctAdults = Math.max(0, Math.floor(signal.distinctAdults));
  const explicitColdStart = signal.explicitColdStart === true;
  if (distinctAdults < 5 && !explicitColdStart) return false;
  try {
    const [reg] = await tx<{ rel: string | null }[]>`
      select to_regclass('marketing.supply_gap_signals') as rel`;
    if (!reg?.rel) return false;
    const appId: AppId = signal.appId ?? (signal.domain === "dating" ? "slop" : signal.domain === "business" ? "peon" : "friends");
    const city = signal.city.trim().toLowerCase();
    const desireLane = desireLaneForSupplyGap(appId, signal.domain);
    const cleanTags = [...new Set(signal.tags.map(t => t.trim().toLowerCase()).filter(t => t.length > 0 && t.length <= 40))].slice(0, 8);
    const observedAt = new Date(signal.observedAt);
    await tx`
      insert into marketing.supply_gap_signals (
        city, app_id, domain, desire_lane, distinct_adults, engagement_count, top_tags, explicit_cold_start, observed_at, updated_at
      ) values (
        ${city}, ${appId}, ${signal.domain}, ${desireLane}, ${distinctAdults}, ${Math.max(1, Math.floor(signal.engagementCount))},
        ${tx.array(cleanTags, "TEXT")}, ${explicitColdStart}, ${observedAt}, ${observedAt}
      )
      on conflict (city, app_id, domain, desire_lane) do update set
        distinct_adults = greatest(marketing.supply_gap_signals.distinct_adults, excluded.distinct_adults),
        engagement_count = greatest(marketing.supply_gap_signals.engagement_count, excluded.engagement_count),
        top_tags = case when coalesce(array_length(excluded.top_tags, 1), 0) > 0 then excluded.top_tags else marketing.supply_gap_signals.top_tags end,
        explicit_cold_start = marketing.supply_gap_signals.explicit_cold_start or excluded.explicit_cold_start,
        observed_at = greatest(marketing.supply_gap_signals.observed_at, excluded.observed_at),
        updated_at = excluded.updated_at`;
    return true;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "42P01" || code === "42501" || code === "3F000") return false;
    throw err;
  }
}

export const FALLBACK_SMS_SESSION_TTL_MS = 2 * HOUR;

export interface WarmExternalEventPeerGroup {
  readonly appId: AppId;
  readonly city: City;
  readonly recId: string;
  readonly provider: ExternalRecProviderId;
  readonly domain: ExternalRecDomain;
  readonly tags: readonly string[];
  readonly memberIds: readonly MemberId[];
  readonly latestAt: number;
}

export interface ExternalFeedbackPeerRow {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly memberAge: number;
  readonly recId: string;
  readonly provider: ExternalRecProviderId;
  readonly domain: ExternalRecDomain;
  readonly city: City;
  readonly tags: readonly string[];
  readonly action: ExternalRecAction;
  readonly createdAt: number;
}

const WARM_POSITIVE_ACTIONS = new Set<ExternalRecAction>(["saved", "liked", "went"]);

export function groupWarmSharedExternalEventPeers(
  rows: readonly ExternalFeedbackPeerRow[],
  opts: {
    readonly appId: AppId;
    readonly city: City;
    readonly now: number;
    readonly windowMs?: number;
    readonly minPeers?: number;
  },
): WarmExternalEventPeerGroup[] {
  const windowMs = opts.windowMs ?? 7 * DAY;
  const minPeers = Math.max(2, opts.minPeers ?? 2);
  const cutoff = opts.now - windowMs;
  const byRec = new Map<string, {
    provider: ExternalRecProviderId;
    domain: ExternalRecDomain;
    tags: Set<string>;
    members: Set<MemberId>;
    latestAt: number;
  }>();
  for (const r of rows) {
    if (r.appId !== opts.appId || r.city !== opts.city) continue;
    if (!canBeMatched(r.memberAge)) continue;
    if (!WARM_POSITIVE_ACTIONS.has(r.action)) continue;
    if (r.createdAt < cutoff || r.createdAt > opts.now) continue;
    let bucket = byRec.get(r.recId);
    if (!bucket) {
      bucket = {
        provider: r.provider,
        domain: r.domain,
        tags: new Set<string>(),
        members: new Set<MemberId>(),
        latestAt: r.createdAt,
      };
      byRec.set(r.recId, bucket);
    }
    bucket.members.add(r.memberId);
    for (const t of r.tags) if (t) bucket.tags.add(t);
    if (r.createdAt > bucket.latestAt) bucket.latestAt = r.createdAt;
  }
  const out: WarmExternalEventPeerGroup[] = [];
  for (const [recId, b] of byRec) {
    if (b.members.size < minPeers) continue;
    out.push({
      appId: opts.appId,
      city: opts.city,
      recId,
      provider: b.provider,
      domain: b.domain,
      tags: [...b.tags].sort(),
      memberIds: [...b.members].sort(),
      latestAt: b.latestAt,
    });
  }
  return out.sort((a, b) => b.latestAt - a.latestAt || a.recId.localeCompare(b.recId));
}

export async function findWarmSharedExternalEventPeers(
  tx: SQL | null,
  opts: {
    readonly appId: AppId;
    readonly city: City;
    readonly now: number;
    readonly windowMs?: number;
    readonly minPeers?: number;
  },
): Promise<WarmExternalEventPeerGroup[]> {
  if (!tx) return [];
  const windowMs = opts.windowMs ?? 7 * DAY;
  const cutoff = new Date(opts.now - windowMs);
  try {
    const dbRows = await tx<{
      member_id: string;
      age: number | null;
      rec_id: string;
      provider: ExternalRecProviderId;
      domain: ExternalRecDomain;
      city: City;
      tags: string[] | null;
      action: ExternalRecAction;
      created_at: Date | string;
    }[]>`
      select
        f.member_id,
        m.age,
        f.rec_id,
        f.provider,
        f.domain,
        f.city,
        f.tags,
        f.action,
        f.created_at
      from network.external_rec_feedback f
      join network.members m on m.app_id = f.app_id and m.id = f.member_id
      where f.app_id = ${opts.appId}
        and f.city = ${opts.city}
        and f.action in ('saved', 'liked', 'went')
        and f.created_at >= ${cutoff}
        and m.age >= 18`;
    const rows: ExternalFeedbackPeerRow[] = dbRows
      .filter(r => typeof r.age === "number" && canBeMatched(r.age))
      .map(r => ({
        appId: opts.appId,
        memberId: r.member_id as MemberId,
        memberAge: Number(r.age),
        recId: r.rec_id,
        provider: r.provider,
        domain: r.domain,
        city: r.city,
        tags: Array.isArray(r.tags) ? r.tags : [],
        action: r.action,
        createdAt: r.created_at instanceof Date ? r.created_at.getTime() : Date.parse(String(r.created_at)),
      }));
    return groupWarmSharedExternalEventPeers(rows, opts);
  } catch (err) {
    if (isMissingRelation(err)) return [];
    throw err;
  }
}

export type FallbackSmsCommand =
  | { readonly kind: "more" }
  | { readonly kind: "skip" }
  | { readonly kind: "save"; readonly index: number }
  | { readonly kind: "report"; readonly index: number };

const MORE_CMD_RE = /^\s*(?:more|show\s+more|more\s+ideas|next)\s*[.!?]*\s*$/i;
const SKIP_CMD_RE = /^\s*(?:skip|pass|not\s+interested)\s*[.!?]*\s*$/i;
const SAVE_CMD_RE = /^\s*(?:save|bookmark|like|going\s+to|interested\s+in)\s+#?(\d{1,2})\s*[.!?]*\s*$/i;
const REPORT_CMD_RE = /^\s*(?:report|flag|scam)\s+#?(\d{1,2})\s*[.!?]*\s*$/i;

const FALLBACK_LEADING_FILLER_RE = /^(?:hey|hi|hello|please|pls|ok|okay|sorry|actually|wait|thanks|thank\s+you)[,\s]+/i;
const FALLBACK_POLITE_FRAME_RE = /^(?:can|could|would|will)\s+you\s+(?!(?:(?:please|pls)[,\s]+)?like\b)/i;
const FALLBACK_TRAILING_COURTESY_RE = /(?:^|[\s,]+)(?:please|pls|thanks|thank\s+you|thx|ty)[.!?]*$/i;

function fallbackCommandText(text: string): string {
  let trimmed = text.trim().replace(/\s+/g, " ");
  for (;;) {
    const next = trimmed
      .replace(FALLBACK_TRAILING_COURTESY_RE, "")
      .replace(FALLBACK_LEADING_FILLER_RE, "")
      .replace(FALLBACK_POLITE_FRAME_RE, "");
    if (next === trimmed) return trimmed;
    trimmed = next;
  }
}

export function parseFallbackSmsCommand(text: string): FallbackSmsCommand | undefined {
  const trimmed = fallbackCommandText(text);
  if (!trimmed) return undefined;
  if (MORE_CMD_RE.test(trimmed)) return { kind: "more" };
  if (SKIP_CMD_RE.test(trimmed)) return { kind: "skip" };
  const save = SAVE_CMD_RE.exec(trimmed);
  if (save) {
    const index = Number(save[1]);
    if (Number.isInteger(index) && index >= 1 && index <= 20) return { kind: "save", index };
  }
  const report = REPORT_CMD_RE.exec(trimmed);
  if (report) {
    const index = Number(report[1]);
    if (Number.isInteger(index) && index >= 1 && index <= 20) return { kind: "report", index };
  }
  return undefined;
}

function defaultKindForDomain(domain: ExternalRecDomain, isMinor: boolean): ExternalRecKind {
  if (isMinor) return "ExtPublicMunicipalEvent";
  switch (domain) {
    case "dating":
      return "ExtDatingSingles";
    case "business":
      return "ExtJobOrGig";
    case "exchange":
      return "ExtClassifiedExchange";
    case "friendship":
    default:
      return "ExtPublicEvent";
  }
}

function isMissingRelation(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === "42P01";
}

type PageConstraints = Pick<ExternalFallbackFetchInput, "requestedWindow" | "availability" | "redLines" | "maxBudgetCents" | "excludedEmployers">;

interface MemberFallbackSession {
  readonly constraints: PageConstraints;
  readonly appId: AppId;
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind: ExternalRecKind;
  readonly candidateTags: readonly string[];
  readonly category?: string;
  readonly shownIds: Set<string>;
  readonly lastShown: readonly ExternalRecommendation[];
  readonly offset: number;
  readonly updatedAt: number;
}

export function formatExternalRecsSms(
  recs: readonly ExternalRecommendation[],
  opts: { readonly includeControls?: boolean; readonly label?: string } = {},
): { readonly body: string; readonly publicLinks: string[] } {
  if (recs.length === 0) return { body: "", publicLinks: [] };
  const label = opts.label ?? externalAttributionLabel;
  const publicLinks: string[] = [];
  const lines = recs.map((rec, idx) => {
    publicLinks.push(rec.url);
    const where = rec.venue ? rec.venue : rec.city.toUpperCase();
    const title = rec.title.trim().slice(0, 80);
    return `${idx + 1}. ${title} (${where}) — ${rec.url}`;
  });
  const footer = opts.includeControls === false
    ? ""
    : ' Reply "save 1", "report 1", "more", or "skip".';
  return {
    body: `${label}:\n${lines.join("\n")}${footer}`,
    publicLinks,
  };
}

export class ExternalFallbackOrchestrator {
  readonly provider: CompositeExternalRecProvider;
  private readonly clock: Clock;
  private readonly onSupplyGap?: (signal: SupplyGapPocketSignal) => Promise<void> | void;
  private readonly sessions = new Map<string, MemberFallbackSession>();

  constructor(opts: {
    readonly clock: Clock;
    readonly provider?: CompositeExternalRecProvider;
    readonly providers?: readonly ExternalRecProvider[];
    readonly sql?: SQL | null;
    readonly env?: Record<string, string | undefined>;
    readonly allowLiveNetwork?: boolean;
    readonly onSupplyGap?: (signal: SupplyGapPocketSignal) => Promise<void> | void;
  }) {
    this.clock = opts.clock;
    const effectiveEnv = opts.env ?? process.env;
    if (opts.provider) {
      const deployedEnv = isProduction(effectiveEnv) || platformEnv(effectiveEnv) === "staging";
      const explicitEnvBlocksSimulated = opts.env !== undefined && !isSimulatedExternalProviderAllowed(opts.env);
      if (
        opts.provider.getHealthSnapshots()["simulated"] !== undefined
        && (deployedEnv || explicitEnvBlocksSimulated)
      ) {
        throw new SimulatedExternalProviderForbiddenError(
          `Refusing to use SimulatedExternalProvider outside dev/simulation mode (PLATFORM_ENV=${effectiveEnv.PLATFORM_ENV ?? "undeclared"}, NODE_ENV=${effectiveEnv.NODE_ENV ?? "undeclared"}). Set NETWORK_EXTERNAL_FALLBACK_LIVE=1 to use real external providers.`,
        );
      }
      this.provider = opts.provider;
    } else {
      this.provider = createDefaultExternalRecProvider({
        clock: opts.clock,
        sql: opts.sql,
        env: opts.env,
        allowLiveNetwork: opts.allowLiveNetwork,
        providers: opts.providers,
      });
    }
    this.onSupplyGap = opts.onSupplyGap;
  }

  hasSimulatedProvider(): boolean {
    return this.provider.getHealthSnapshots()["simulated"] !== undefined;
  }

  hasConfiguredProviders(): boolean {
    return Object.keys(this.provider.getHealthSnapshots()).length > 0;
  }

  private sessionKey(appId: AppId, memberId: MemberId): string {
    return `${appId}:${memberId}`;
  }

  hasActiveSession(appId: AppId, memberId: MemberId, maxAgeMs = FALLBACK_SMS_SESSION_TTL_MS): boolean {
    const key = this.sessionKey(appId, memberId);
    const s = this.sessions.get(key);
    if (!s || s.lastShown.length === 0) return false;
    const age = this.clock.now() - s.updatedAt;
    if (age < 0 || age > maxAgeMs) {
      this.sessions.delete(key);
      return false;
    }
    return true;
  }

  async hasActiveSessionAsync(
    tx: SQL | null,
    appId: AppId,
    memberId: MemberId,
    maxAgeMs = FALLBACK_SMS_SESSION_TTL_MS,
  ): Promise<boolean> {
    if (!tx) return this.hasActiveSession(appId, memberId, maxAgeMs);
    const loaded = await this.loadSession(tx, appId, memberId, maxAgeMs);
    return Boolean(loaded && loaded.lastShown.length > 0);
  }

  private async loadSession(
    tx: SQL | null,
    appId: AppId,
    memberId: MemberId,
    maxAgeMs = FALLBACK_SMS_SESSION_TTL_MS,
  ): Promise<MemberFallbackSession | undefined> {
    const key = this.sessionKey(appId, memberId);
    const mem = tx ? undefined : this.sessions.get(key);
    const now = this.clock.now();
    if (mem) {
      const age = now - mem.updatedAt;
      if (age >= 0 && age <= maxAgeMs && mem.lastShown.length > 0) return mem;
      this.sessions.delete(key);
    }
    if (!tx) return undefined;
    await tx`select pg_advisory_xact_lock(hashtextextended(${`external-page:${key}`}, 0))`;
    try {
      const [row] = await tx<{
        constraints_json: PageConstraints;
        city: City;
        domain: ExternalRecDomain;
        kind: ExternalRecKind;
        candidate_tags: string[] | null;
        category: string | null;
        shown_ids: string[] | null;
        last_shown: unknown;
        session_offset: number;
        updated_at: Date | string;
        expires_at: Date | string;
      }[]>`
        select city, domain, kind, candidate_tags, category, shown_ids, last_shown, session_offset, updated_at, expires_at, constraints_json
        from network.external_fallback_sessions
        where app_id = ${appId} and member_id = ${memberId}
          and expires_at > ${new Date(now)}
        limit 1 for update`;
      if (!row) return undefined;
      const updatedAt = row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(String(row.updated_at));
      if (!Number.isFinite(updatedAt) || now < updatedAt || now - updatedAt > maxAgeMs) return undefined;
      const rawLast = typeof row.last_shown === "string"
        ? JSON.parse(row.last_shown) as ExternalRecommendation[]
        : Array.isArray(row.last_shown)
          ? row.last_shown as ExternalRecommendation[]
          : [];
      if (rawLast.length === 0) return undefined;
      const hydrated: MemberFallbackSession = {
        constraints: row.constraints_json,
        appId,
        city: row.city,
        domain: row.domain,
        kind: row.kind,
        candidateTags: Array.isArray(row.candidate_tags) ? row.candidate_tags : [],
        ...(row.category ? { category: row.category } : {}),
        shownIds: new Set(Array.isArray(row.shown_ids) ? row.shown_ids : []),
        lastShown: rawLast,
        offset: Number(row.session_offset ?? 0),
        updatedAt,
      };
      return hydrated;
    } catch (err) {
      if (isMissingRelation(err)) return undefined;
      throw err;
    }
  }

  private async saveSession(tx: SQL | null, memberId: MemberId, session: MemberFallbackSession): Promise<void> {
    if (!tx) {
      this.sessions.set(this.sessionKey(session.appId, memberId), session);
      return;
    }
    try {
      const updatedAt = new Date(session.updatedAt);
      const expiresAt = new Date(session.updatedAt + FALLBACK_SMS_SESSION_TTL_MS);
      const changed = await tx`
        insert into network.external_fallback_sessions (
          app_id, member_id, city, domain, kind, candidate_tags, category,
          shown_ids, last_shown, session_offset, updated_at, expires_at, constraints_json
        ) values (
          ${session.appId}, ${memberId}, ${session.city}, ${session.domain}, ${session.kind},
          ${tx.array([...session.candidateTags], "TEXT")}, ${session.category ?? null},
          ${tx.array([...session.shownIds], "TEXT")}, ${JSON.stringify(session.lastShown)}::text::jsonb,
          ${session.offset}, ${updatedAt}, ${expiresAt}, ${JSON.stringify(session.constraints)}::text::jsonb
        )
        on conflict (app_id, member_id) do update set
          city = excluded.city,
          domain = excluded.domain,
          kind = excluded.kind,
          candidate_tags = excluded.candidate_tags,
          category = excluded.category,
          constraints_json = excluded.constraints_json,
          shown_ids = excluded.shown_ids,
          last_shown = excluded.last_shown,
          session_offset = excluded.session_offset,
          updated_at = excluded.updated_at,
          expires_at = excluded.expires_at
        where network.external_fallback_sessions.updated_at <= excluded.updated_at
        returning member_id`;
      if (!changed.length) throw new Error("The recommendation page changed during lookup");
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
    }
  }

  async deletePersistedSession(tx: SQL | null, appId: AppId, memberId: MemberId): Promise<void> {
    this.sessions.delete(this.sessionKey(appId, memberId));
    if (!tx) return;
    try {
      await tx`
        delete from network.external_fallback_sessions
        where app_id = ${appId} and member_id = ${memberId}`;
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
    }
  }

  invalidateOnNewerMemberProbe(appId: AppId, memberId: MemberId, probeSentAt: number): void {
    const key = this.sessionKey(appId, memberId);
    const s = this.sessions.get(key);
    if (s && probeSentAt >= s.updatedAt) {
      this.sessions.delete(key);
    }
  }

  clearMemberSession(appId: AppId, memberId: MemberId): void {
    this.sessions.delete(this.sessionKey(appId, memberId));
  }

  async findWarmSharedExternalEventPeers(
    tx: SQL | null,
    opts: {
      readonly appId: AppId;
      readonly city: City;
      readonly windowMs?: number;
      readonly minPeers?: number;
    },
  ): Promise<WarmExternalEventPeerGroup[]> {
    return findWarmSharedExternalEventPeers(tx, { ...opts, now: this.clock.now() });
  }

  shouldTrigger(input: ExternalFallbackTriggerInput): boolean {
    const minInNetwork = input.minInNetwork ?? externalDefaultMinInNetwork;
    const waitHours = input.waitHours ?? externalDefaultWaitHours;
    if (input.memberRequested && input.inNetworkCount < minInNetwork) return true;
    return externalFallbackTriggered(input.inNetworkCount, minInNetwork, input.hoursWaited, waitHours);
  }

  private async pageAllowance(tx: SQL, appId: AppId, memberId: MemberId, requested: number, now: number): Promise<number> {
    const [row] = await tx<{ daily: number; weekly: number }[]>`
      select count(*) filter (where created_at >= ${new Date(now - DAY)})::int as daily,
             count(*)::int as weekly
      from network.external_rec_feedback
      where app_id = ${appId} and member_id = ${memberId} and action = 'shown'
        and created_at >= ${new Date(now - 7 * DAY)}`;
    let allowed = 0;
    while (row && allowed < requested && externalFallbackBudgetAllowed(row.daily + allowed, row.weekly + allowed, false)) allowed++;
    return allowed;
  }

  async fetchRecommendations(tx: SQL | null, input: ExternalFallbackFetchInput): Promise<ExternalFallbackResult> {
    const now = this.clock.now();
    if (!this.shouldTrigger(input)) {
      return { triggered: false, recs: [], publicLinks: [] };
    }
    if (!this.hasConfiguredProviders()) {
      return { triggered: false, blockedReason: "live_providers_required", recs: [], publicLinks: [] };
    }

    const isMinor = !canBeMatched(input.memberAge);
    const domain: ExternalRecDomain = isMinor ? "friendship" : input.domain;
    const kind: ExternalRecKind = isMinor
      ? "ExtPublicMunicipalEvent"
      : (input.kind ?? defaultKindForDomain(domain, false));

    if (!externalRecAllowedInApp(input.appId, kind)) {
      return { triggered: false, blockedReason: "app_disallowed", recs: [], publicLinks: [] };
    }
    if (isMinor && !externalRecAllowedForAge(kind, "AudienceAllAges", true, input.memberAge)) {
      return { triggered: false, blockedReason: "age_disallowed", recs: [], publicLinks: [] };
    }

    const requested = Math.max(1, Math.min(5, input.limit ?? 3));
    const offset = Math.max(0, input.offset ?? 0);

    const res = await this.provider.query({
      appId: input.appId,
      city: input.city,
      domain,
      kind,
      memberAge: input.memberAge,
      candidateTags: input.candidateTags,
      ...(input.category ? { category: input.category } : {}),
      limit: Math.min(12, requested + offset + 3),
      ...(input.memberName ? { memberName: input.memberName } : {}),
      ...(input.memberPhone ? { memberPhone: input.memberPhone } : {}),
      ...(input.memberEmail ? { memberEmail: input.memberEmail } : {}),
      ...(input.memberNeighborhood ? { memberNeighborhood: input.memberNeighborhood } : {}),
      ...(input.privateFacts ? { privateFacts: input.privateFacts } : {}),
      ...(input.excludedEmployers ? { excludedEmployers: input.excludedEmployers } : {}),
      ...(input.redLines ? { redLines: input.redLines } : {}),
      ...(input.maxBudgetCents !== undefined ? { maxBudgetCents: input.maxBudgetCents } : {}),
      ...(input.requestedWindow ? { requestedWindow: { startMs: input.requestedWindow.from, endMs: input.requestedWindow.to } } : {}),
    });

    if (!res.ok) {
      return { triggered: false, blockedReason: res.blockedReason ?? "provider_unavailable", recs: [], publicLinks: [] };
    }

    const session = await this.loadSession(tx, input.appId, input.memberId);
    const limit = tx && !input.replay ? await this.pageAllowance(tx, input.appId, input.memberId, requested, now) : requested;
    if (!limit) return { triggered: false, blockedReason: "budget_exceeded", recs: [], publicLinks: [] };
    const excludeShownBeforeMs = input.replay
      ? Math.min(now, (input.replayReceivedAt ?? now)) - 1
      : undefined;
    const hidden = await this.memberHiddenRecIds(tx, input.appId, input.memberId, now, excludeShownBeforeMs);
    const filtered = res.items.filter(item => {
      if (hidden.has(item.id)) return false;
      if (!input.replay && session && offset > 0 && session.shownIds.has(item.id)) return false;
      if (item.kind !== "ExtJobOrGig" && item.kind !== "ExtClassifiedExchange" && (input.requestedWindow || input.availability)) {
        const { startsAt, endsAt } = item;
        if (startsAt === undefined) return false;
        const fits = (window: PresenceWindow) => endsAt === undefined
          ? presenceWindowContains(window, startsAt)
          : presenceWindowCovers(window, { from: startsAt, to: endsAt });
        if (input.requestedWindow && !fits(input.requestedWindow)) return false;
        if (input.availability && !input.availability.some(fits)) return false;
      }
      if (isMinor && (item.audienceCeiling !== "AudienceAllAges" || !item.vettedAllAges)) return false;
      return externalRecAllowedForAge(item.kind, item.audienceCeiling, item.vettedAllAges, input.memberAge)
        && externalRecAllowedInApp(input.appId, item.kind);
    });
    const page = filtered.slice(0, limit);
    if (page.length === 0) {
      return { triggered: true, recs: [], publicLinks: [] };
    }

    if (!input.replay) {
      for (const rec of page) {
        await this.recordFeedback(tx, {
          appId: input.appId,
          memberId: input.memberId,
          memberAge: input.memberAge,
          recId: rec.id,
          provider: rec.provider,
          domain,
          city: input.city,
          tags: rec.tags,
          action: "shown",
          simHashHex: rec.simHashHex,
          now,
        });
      }

      const shownIds = new Set(session?.shownIds ?? []);
      for (const rec of page) shownIds.add(rec.id);
      const { requestedWindow, availability, redLines, maxBudgetCents, excludedEmployers } = input;
      await this.saveSession(tx, input.memberId, {
        constraints: { requestedWindow, availability, redLines, maxBudgetCents, excludedEmployers },
        appId: input.appId,
        city: input.city,
        domain,
        kind,
        candidateTags: [...input.candidateTags],
        ...(input.category ? { category: input.category } : {}),
        shownIds,
        lastShown: page,
        offset: offset + page.length,
        updatedAt: now,
      });
    }

    const formatted = formatExternalRecsSms(page);
    return {
      triggered: true,
      recs: page,
      publicLinks: formatted.publicLinks,
      body: formatted.body,
    };
  }

  async estimateBestExternalRecScore(
    input: Omit<ExternalFallbackFetchInput, "inNetworkCount" | "hoursWaited" | "replay" | "replayReceivedAt" | "offset">,
  ): Promise<number> {
    const isMinor = !canBeMatched(input.memberAge);
    const domain: ExternalRecDomain = isMinor ? "friendship" : input.domain;
    const kind: ExternalRecKind = isMinor
      ? "ExtPublicMunicipalEvent"
      : (input.kind ?? defaultKindForDomain(domain, false));
    if (!externalRecAllowedInApp(input.appId, kind)) return 0;
    if (isMinor && !externalRecAllowedForAge(kind, "AudienceAllAges", true, input.memberAge)) return 0;
    const res = await this.provider.query({
      appId: input.appId,
      city: input.city,
      domain,
      kind,
      memberAge: input.memberAge,
      candidateTags: input.candidateTags,
      ...(input.category ? { category: input.category } : {}),
      limit: Math.max(1, Math.min(6, input.limit ?? 3)),
      ...(input.memberName ? { memberName: input.memberName } : {}),
      ...(input.memberPhone ? { memberPhone: input.memberPhone } : {}),
      ...(input.memberEmail ? { memberEmail: input.memberEmail } : {}),
      ...(input.memberNeighborhood ? { memberNeighborhood: input.memberNeighborhood } : {}),
      ...(input.privateFacts ? { privateFacts: input.privateFacts } : {}),
      ...(input.excludedEmployers ? { excludedEmployers: input.excludedEmployers } : {}),
      ...(input.redLines ? { redLines: input.redLines } : {}),
      ...(input.maxBudgetCents !== undefined ? { maxBudgetCents: input.maxBudgetCents } : {}),
    }).catch(() => ({ ok: false as const, items: [] as ExternalRecommendation[] }));
    if (!res.ok || res.items.length === 0) return 0;
    const wanted = new Set(input.candidateTags.map((t) => t.trim().toLowerCase()).filter(Boolean));
    const now = this.clock.now();
    let best = 0;
    for (const item of res.items) {
      let score = 600;
      let tagHits = 0;
      for (const t of item.tags) {
        if (wanted.has(t.trim().toLowerCase())) tagHits += 1;
      }
      score += Math.min(240, tagHits * 120);
      if (item.startsAt !== undefined && item.startsAt >= now && item.startsAt <= now + 14 * DAY) {
        score += 60;
      }
      if (item.venue) score += 50;
      if (score > best) best = score;
    }
    return Math.min(950, best);
  }

  private async memberHiddenRecIds(
    tx: SQL | null,
    appId: AppId,
    memberId: MemberId,
    now = this.clock.now(),
    excludeShownBeforeMs?: number,
  ): Promise<Set<string>> {
    if (!tx) return new Set();
    try {
      const shownCutoff = new Date(now - 14 * DAY);
      const shownUpper = excludeShownBeforeMs !== undefined ? new Date(excludeShownBeforeMs) : null;
      const rows = await tx<{ rec_id: string }[]>`
        select distinct rec_id from network.external_rec_feedback
        where app_id = ${appId} and member_id = ${memberId}
          and (
            action in ('dismissed', 'reported_scam', 'went')
            or (
              action = 'shown'
              and created_at >= ${shownCutoff}
              and (${shownUpper}::timestamptz is null or created_at < ${shownUpper})
            )
          )`;
      return new Set(rows.map(r => r.rec_id));
    } catch (err) {
      if (isMissingRelation(err)) return new Set();
      throw err;
    }
  }

  async recordVerifiedMemberFeedback(
    tx: SQL | null,
    input: {
      readonly appId: AppId;
      readonly memberId: MemberId;
      readonly memberAge: number;
      readonly recId: string;
      readonly action: ExternalRecAction;
      readonly now?: number;
    },
  ): Promise<boolean> {
    if (input.action === "shown") return false;
    const session = this.sessions.get(this.sessionKey(input.appId, input.memberId));
    const fromSession = session?.lastShown.find(r => r.id === input.recId);
    if (fromSession) {
      await this.recordFeedback(tx, {
        appId: input.appId,
        memberId: input.memberId,
        memberAge: input.memberAge,
        recId: fromSession.id,
        provider: fromSession.provider,
        domain: fromSession.domain,
        city: fromSession.city,
        tags: fromSession.tags,
        action: input.action,
        simHashHex: fromSession.simHashHex,
        now: input.now,
      });
      return true;
    }
    if (!tx) return false;
    try {
      const [shown] = await tx<{
        provider: ExternalRecProviderId;
        domain: ExternalRecDomain;
        city: City;
        tags: string[];
      }[]>`
        select provider, domain, city, tags from network.external_rec_feedback
        where app_id = ${input.appId}
          and member_id = ${input.memberId}
          and rec_id = ${input.recId}
          and action = 'shown'
        order by created_at desc
        limit 1`;
      if (!shown) return false;
      await this.recordFeedback(tx, {
        appId: input.appId,
        memberId: input.memberId,
        memberAge: input.memberAge,
        recId: input.recId,
        provider: shown.provider,
        domain: shown.domain,
        city: shown.city,
        tags: Array.isArray(shown.tags) ? shown.tags : [],
        action: input.action,
        now: input.now,
      });
      return true;
    } catch (err) {
      if (isMissingRelation(err)) return false;
      throw err;
    }
  }

  async recordFeedback(tx: SQL | null, input: ExternalFeedbackRecordInput): Promise<void> {
    const now = input.now ?? this.clock.now();
    if (input.action === "reported_scam") {
      await this.provider.quarantineKey(input.recId, "rec_id", "member_reported_scam");
      if (input.simHashHex) {
        await this.provider.quarantineKey(input.simHashHex, "simhash", "member_reported_scam");
      }
    }
    if (!tx) return;
    try {
      await tx`
        insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, tags, action, created_at)
        values (
          ${input.appId},
          ${input.memberId},
          ${input.recId},
          ${input.provider},
          ${input.domain},
          ${input.city},
          ${tx.array([...(input.tags ?? [])], "TEXT")},
          ${input.action},
          ${new Date(now)}
        )`;
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
    }

    // Emit k>=5 adult-only supply-gap pocket signal when engaged adults cross the anonymity threshold.
    if (
      canBeMatched(input.memberAge)
      && this.onSupplyGap
      && (input.action === "clicked" || input.action === "liked" || input.action === "saved" || input.action === "went")
    ) {
      await this.maybeEmitSupplyGapPocket(tx, input.appId, input.city, input.domain, input.tags ?? [], now);
    }
  }

  private async maybeEmitSupplyGapPocket(
    tx: SQL,
    appId: AppId,
    city: City,
    domain: ExternalRecDomain,
    tags: readonly string[],
    now: number,
  ): Promise<void> {
    if (!this.onSupplyGap) return;
    try {
      const since = new Date(now - 30 * DAY);
      const [row] = await tx<{ adults: number; engagements: number }[]>`
        select
          count(distinct f.member_id)::int as adults,
          count(*)::int as engagements
        from network.external_rec_feedback f
        join network.members m on m.app_id = f.app_id and m.id = f.member_id
        where f.city = ${city}
          and f.domain = ${domain}
          and f.action in ('clicked', 'liked', 'saved', 'went')
          and f.created_at >= ${since}
          and m.age >= 18`;
      const adults = Number(row?.adults ?? 0);
      const engagements = Number(row?.engagements ?? 0);
      if (adults >= 5) {
        await this.onSupplyGap({
          appId,
          city,
          domain,
          tags: [...tags].slice(0, 6),
          distinctAdults: adults,
          engagementCount: engagements,
          observedAt: now,
        });
      }
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
    }
  }

  async handleSmsCommand(
    tx: SQL | null,
    opts: {
      readonly appId: AppId;
      readonly memberId: MemberId;
      readonly memberAge: number;
      readonly command: FallbackSmsCommand;
    },
  ): Promise<{ readonly body: string; readonly publicLinks: readonly string[] } | undefined> {
    const session = await this.loadSession(tx, opts.appId, opts.memberId);
    if (!session || session.lastShown.length === 0) return undefined;
    const now = this.clock.now();

    if (opts.command.kind === "skip") {
      for (const rec of session.lastShown) {
        await this.recordFeedback(tx, {
          appId: opts.appId,
          memberId: opts.memberId,
          memberAge: opts.memberAge,
          recId: rec.id,
          provider: rec.provider,
          domain: session.domain,
          city: session.city,
          tags: rec.tags,
          action: "dismissed",
          simHashHex: rec.simHashHex,
          now,
        });
      }
      await this.deletePersistedSession(tx, opts.appId, opts.memberId);
      return { body: "Got it — skipped those external picks. I'll keep looking inside The Network.", publicLinks: [] };
    }

    if (opts.command.kind === "save") {
      const rec = session.lastShown[opts.command.index - 1];
      if (!rec) return { body: `Pick a number between 1 and ${session.lastShown.length} to save.`, publicLinks: [] };
      await this.recordFeedback(tx, {
        appId: opts.appId,
        memberId: opts.memberId,
        memberAge: opts.memberAge,
        recId: rec.id,
        provider: rec.provider,
        domain: session.domain,
        city: session.city,
        tags: rec.tags,
        action: "saved",
        simHashHex: rec.simHashHex,
        now,
      });
      return { body: `Saved #${opts.command.index} (${rec.title}).`, publicLinks: [] };
    }

    if (opts.command.kind === "report") {
      const rec = session.lastShown[opts.command.index - 1];
      if (!rec) return { body: `Pick a number between 1 and ${session.lastShown.length} to report.`, publicLinks: [] };
      await this.recordFeedback(tx, {
        appId: opts.appId,
        memberId: opts.memberId,
        memberAge: opts.memberAge,
        recId: rec.id,
        provider: rec.provider,
        domain: session.domain,
        city: session.city,
        tags: rec.tags,
        action: "reported_scam",
        simHashHex: rec.simHashHex,
        now,
      });
      return { body: `Thanks — reported and hidden #${opts.command.index} (${rec.title}).`, publicLinks: [] };
    }

    // "more"
    const next = await this.fetchRecommendations(tx, {
      appId: opts.appId,
      memberId: opts.memberId,
      memberAge: opts.memberAge,
      city: session.city,
      domain: session.domain,
      kind: session.kind,
      candidateTags: session.candidateTags,
      ...session.constraints,
      ...(session.category ? { category: session.category } : {}),
      inNetworkCount: 0,
      hoursWaited: externalDefaultWaitHours,
      memberRequested: true,
      offset: session.offset,
      limit: 3,
    });
    if (!next.body) {
      return { body: "That's all the public options I have right now. I'll text you when someone in The Network matches.", publicLinks: [] };
    }
    return { body: next.body, publicLinks: next.publicLinks };
  }
}

export async function purgeExpiredExternalRecCache(tx: SQL, now: number): Promise<number> {
  let purged = 0;
  try {
    const rows = await tx<{ cache_key: string }[]>`
      delete from platform.external_rec_cache
      where expires_at <= ${new Date(now)}
      returning cache_key`;
    purged += rows.length;
  } catch (err) {
    if (!isMissingRelation(err)) throw err;
  }
  try {
    await tx`
      delete from network.external_fallback_sessions
      where expires_at <= ${new Date(now)}`;
  } catch (err) {
    if (!isMissingRelation(err)) throw err;
  }
  return purged;
}
