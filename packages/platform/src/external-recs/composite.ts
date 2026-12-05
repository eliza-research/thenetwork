import {
  AimdController,
  ancestorsOf,
  buildHierarchySpecs,
  buildSanitizedExternalQuery,
  canBeMatched,
  canJoin,
  CITY_TZ,
  estimateTravelMinutes,
  evaluateComplianceGate,
  externalRecAllowedForAge,
  externalRecAllowedInApp,
  findNeighborhood,
  fullJitterDelayMs,
  getCity,
  HierarchicalGcraLimiter,
  localParts,
  MultiSignalCircuitBreaker,
  screenExternalRecommendation,
  tagSubsumes,
  type AimdSnapshot,
  type BreakerSnapshot,
  type Clock,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type ExternalRecommendation,
  type RuntimeEnvironment,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import type { SQL } from "../../../core/src/runtime/postgres.ts";
import { filterExcludedEmployers } from "./career.ts";
import { eventPassesRedLines } from "./events.ts";
import { parameterizeLocalExchangeUrl } from "./local-exchange.ts";
import {
  toDbAudienceCeiling,
  type CompositeExternalRecResult,
  type ExternalRecFetchContext,
  type ExternalRecFetchFn,
  type ExternalRecProvider,
  type ExternalRecQueryOptions,
} from "./types.ts";

export interface CompositeExternalRecOptions {
  readonly clock: Clock;
  readonly providers: readonly ExternalRecProvider[];
  readonly sql?: SQL | null;
  readonly fetchImpl?: ExternalRecFetchFn;
  readonly allowLiveNetwork?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly runtimeEnv?: RuntimeEnvironment;
  readonly maxCacheEntries?: number;
  readonly userAgent?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxResponseBytes?: number;
}

interface CacheEntry {
  readonly items: readonly ExternalRecommendation[];
  readonly fetchedAt: number;
  readonly expiresAt: number;
  readonly staleUntil: number;
  readonly providersCalled: readonly ExternalRecProviderId[];
}

export type QuarantineKind = "rec_id" | "simhash" | "domain";

const DEFAULT_USER_AGENT = "TheNetworkExternalDiscovery/1.0 (+https://ntwrk.party)";
const PROVIDER_DIVERSITY_PENALTY = 85;
const EVENT_REC_KINDS: ReadonlySet<ExternalRecKind> = new Set([
  "ExtPublicEvent",
  "ExtPublicMunicipalEvent",
  "ExtDatingSingles",
]);

function sharedOntologyAncestor(a: string, b: string): boolean {
  const ancA = ancestorsOf(a);
  if (ancA.length === 0) return false;
  const ancB = new Set(ancestorsOf(b).map(x => x.tagId));
  return ancA.some(x => ancB.has(x.tagId));
}

function computeTagAffinityScore(rec: ExternalRecommendation, candidateTags: readonly string[]): number {
  if (candidateTags.length === 0) return 175;
  const haystack = `${rec.title} ${rec.summary} ${rec.venue ?? ""}`.toLowerCase();
  let sum = 0;
  for (const qTag of candidateTags) {
    let best = 0;
    if (rec.tags.includes(qTag)) {
      best = 1;
    } else if (rec.tags.some(rTag => tagSubsumes(qTag, rTag) || tagSubsumes(rTag, qTag))) {
      best = 0.7;
    } else if (rec.tags.some(rTag => sharedOntologyAncestor(qTag, rTag))) {
      best = 0.45;
    }
    if (best < 0.5) {
      const slug = qTag.split(":").pop()!.replace(/_/g, " ").trim().toLowerCase();
      if (slug.length >= 3 && haystack.includes(slug)) {
        best = 0.5;
      }
    }
    sum += best;
  }
  const ratio = Math.min(1, sum / candidateTags.length);
  return Math.round(ratio * 350);
}

function computeScheduleScore(rec: ExternalRecommendation, opts: ExternalRecQueryOptions, nowMs: number): number {
  if (rec.startsAt === undefined) return 140;
  const hoursAhead = (rec.startsAt - nowMs) / 3_600_000;
  let imminence = 60;
  if (hoursAhead >= 12 && hoursAhead <= 168) imminence = 150;
  else if (hoursAhead > 2 && hoursAhead < 12) imminence = 120;
  else if (hoursAhead > 168 && hoursAhead <= 336) imminence = 110;
  else if (hoursAhead > 0 && hoursAhead <= 2) imminence = 75;

  let slotFit = 60;
  if (opts.requestedWindow) {
    slotFit = rec.startsAt >= opts.requestedWindow.startMs && rec.startsAt <= opts.requestedWindow.endMs ? 100 : 0;
  } else if (opts.freeSlots && opts.freeSlots.length > 0) {
    const parts = localParts(rec.startsAt, CITY_TZ[opts.city]);
    const matches = opts.freeSlots.some(
      slot => slot.weekday === parts.weekday && parts.hour >= slot.startHour && parts.hour < slot.endHour,
    );
    slotFit = matches ? 100 : 10;
  }
  return imminence + slotFit;
}

function computeNeighborhoodScore(rec: ExternalRecommendation, opts: ExternalRecQueryOptions): number {
  const memberArea = opts.memberNeighborhood?.trim();
  if (!memberArea) return 100;
  const haystack = `${rec.venue ?? ""} ${rec.title} ${rec.summary}`.toLowerCase();
  const memberHood = findNeighborhood(opts.city, memberArea);
  const directTerms = memberHood
    ? [memberHood.name, ...memberHood.aliases].map(t => t.toLowerCase())
    : [memberArea.toLowerCase()];
  if (directTerms.some(term => term.length >= 3 && haystack.includes(term))) {
    return 200;
  }
  const citySpec = getCity(opts.city);
  if (!citySpec) return 90;
  const fromName = memberHood?.name ?? memberArea;
  let closestMinutes = Number.POSITIVE_INFINITY;
  for (const hood of citySpec.neighborhoods) {
    const names = [hood.name, ...hood.aliases];
    if (names.some(n => n.length >= 4 && haystack.includes(n.toLowerCase()))) {
      const mins = estimateTravelMinutes(opts.city, fromName, hood.name);
      if (mins < closestMinutes) closestMinutes = mins;
    }
  }
  if (!Number.isFinite(closestMinutes)) return 90;
  const maxTravel = Math.max(15, opts.maxTravelMinutes ?? 45);
  if (closestMinutes <= 15) return 185;
  if (closestMinutes <= maxTravel) {
    return Math.max(30, Math.round(170 * (1 - closestMinutes / (maxTravel * 1.35))));
  }
  return 20;
}

function computeBudgetScore(rec: ExternalRecommendation, opts: ExternalRecQueryOptions): number {
  if (rec.kind === "ExtJobOrGig") {
    return rec.priceCents !== undefined && rec.priceCents !== null && rec.priceCents > 0 ? 110 : 75;
  }
  if (rec.priceCents === 0) return 120;
  if (rec.priceCents === undefined || rec.priceCents === null) return 75;
  if (opts.maxBudgetCents !== undefined && Number.isFinite(opts.maxBudgetCents)) {
    if (rec.priceCents > opts.maxBudgetCents) return 0;
    return Math.round(60 + 60 * (1 - rec.priceCents / Math.max(1, opts.maxBudgetCents)));
  }
  if (rec.priceCents <= 2_500) return 100;
  if (rec.priceCents <= 6_000) return 80;
  return 60;
}

function computeMetadataQualityScore(rec: ExternalRecommendation): number {
  let score = 0;
  if (rec.venue) score += 30;
  if (rec.startsAt !== undefined || (rec.priceCents !== undefined && rec.priceCents !== null)) score += 25;
  if (rec.tags.some(t => t.includes(":"))) score += 25;
  return score;
}

export function scoreExternalRecommendation(
  rec: ExternalRecommendation,
  opts: ExternalRecQueryOptions,
  nowMs: number,
): number {
  const total =
    computeTagAffinityScore(rec, opts.candidateTags) +
    computeScheduleScore(rec, opts, nowMs) +
    computeNeighborhoodScore(rec, opts) +
    computeBudgetScore(rec, opts) +
    computeMetadataQualityScore(rec);
  return Math.max(0, Math.min(1000, total));
}

export function rankExternalRecommendations(
  items: readonly ExternalRecommendation[],
  opts: ExternalRecQueryOptions,
  nowMs: number,
  limit?: number,
): ExternalRecommendation[] {
  const cap = limit !== undefined ? Math.max(0, Math.min(items.length, limit)) : items.length;
  if (cap === 0 || items.length === 0) return [];
  const pool = items.map((rec) => ({
    rec,
    baseScore: scoreExternalRecommendation(rec, opts, nowMs),
    startsAt: rec.startsAt ?? Number.MAX_SAFE_INTEGER,
  }));
  const picked: ExternalRecommendation[] = [];
  const used = new Array<boolean>(pool.length).fill(false);
  const providerCounts = new Map<ExternalRecProviderId, number>();

  for (let slot = 0; slot < cap; slot++) {
    let bestIdx = -1;
    let bestEffective = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue;
      const entry = pool[i]!;
      const count = providerCounts.get(entry.rec.provider) ?? 0;
      const effective = entry.baseScore - count * PROVIDER_DIVERSITY_PENALTY;
      if (bestIdx === -1) {
        bestIdx = i;
        bestEffective = effective;
        continue;
      }
      const best = pool[bestIdx]!;
      if (
        effective > bestEffective ||
        (effective === bestEffective &&
          (entry.baseScore > best.baseScore ||
            (entry.baseScore === best.baseScore &&
              (entry.startsAt < best.startsAt ||
                (entry.startsAt === best.startsAt && entry.rec.id < best.rec.id)))))
      ) {
        bestIdx = i;
        bestEffective = effective;
      }
    }
    if (bestIdx === -1) break;
    used[bestIdx] = true;
    const chosen = pool[bestIdx]!.rec;
    picked.push(chosen);
    providerCounts.set(chosen.provider, (providerCounts.get(chosen.provider) ?? 0) + 1);
  }
  return picked;
}

function buildCacheKey(appId: string, query: SanitizedExternalQuery): string {
  return [
    appId,
    query.city,
    query.domain,
    query.kind,
    query.audienceCeiling,
    query.category ?? "",
    query.publicTags.join(","),
  ].join("|");
}

function resolveRuntimeEnv(
  explicit: RuntimeEnvironment | undefined,
  env: Record<string, string | undefined>,
): RuntimeEnvironment {
  if (explicit) return explicit;
  const raw = (env.NETWORK_ENV ?? env.NODE_ENV ?? "dev").trim().toLowerCase();
  if (raw === "production" || raw === "staging" || raw === "test") return raw;
  return "dev";
}

export class CompositeExternalRecProvider {
  private readonly clock: Clock;
  private readonly providers: readonly ExternalRecProvider[];
  private readonly sql: SQL | null;
  private readonly fetchImpl?: ExternalRecFetchFn;
  private readonly allowLiveNetwork: boolean;
  private readonly env: Record<string, string | undefined>;
  private readonly runtimeEnv: RuntimeEnvironment;
  private readonly maxCacheEntries: number;
  private readonly userAgent: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxResponseBytes: number;

  private readonly gcra: HierarchicalGcraLimiter;
  private readonly aimds = new Map<ExternalRecProviderId, AimdController>();
  private readonly breakers = new Map<ExternalRecProviderId, MultiSignalCircuitBreaker>();
  private readonly l1Cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<CacheEntry & { rejectedCount: number; staleServed: boolean; blockedReason?: string }>>();

  private readonly quarantinedIds = new Set<string>();
  private readonly quarantinedSimHashes = new Set<string>();
  private readonly quarantinedDomains = new Set<string>();

  constructor(opts: CompositeExternalRecOptions) {
    this.clock = opts.clock;
    this.providers = [...opts.providers];
    this.sql = opts.sql ?? null;
    this.fetchImpl = opts.fetchImpl;
    this.allowLiveNetwork = opts.allowLiveNetwork ?? false;
    this.env = opts.env ?? {};
    this.runtimeEnv = resolveRuntimeEnv(opts.runtimeEnv, this.env);
    this.maxCacheEntries = Math.max(16, opts.maxCacheEntries ?? 256);
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 8_000;
    this.defaultMaxResponseBytes = opts.defaultMaxResponseBytes ?? 512 * 1024;
    this.gcra = new HierarchicalGcraLimiter({ clock: this.clock });

    for (const provider of this.providers) {
      if (!this.aimds.has(provider.id)) {
        this.aimds.set(
          provider.id,
          new AimdController({
            clock: this.clock,
            config: {
              minConcurrency: 1,
              maxConcurrency: Math.max(1, provider.pacing.maxConcurrency),
              initialConcurrency: Math.max(1, provider.pacing.maxConcurrency),
            },
          }),
        );
      }
      if (!this.breakers.has(provider.id)) {
        this.breakers.set(
          provider.id,
          new MultiSignalCircuitBreaker({
            clock: this.clock,
            scopeKey: `external_recs:${provider.id}`,
            thresholds: {
              consecutiveServerErrors: 3,
              baseCooldownMs: 60_000,
              maxCooldownMs: 1_800_000,
            },
          }),
        );
      }
    }
  }

  async quarantineKey(key: string, kind: QuarantineKind, reason: string): Promise<void> {
    const clean = key.trim();
    if (!clean) return;
    if (kind === "rec_id") this.quarantinedIds.add(clean);
    else if (kind === "simhash") this.quarantinedSimHashes.add(clean.toLowerCase());
    else this.quarantinedDomains.add(clean.toLowerCase());

    for (const [cacheKey, entry] of this.l1Cache.entries()) {
      const filtered = this.filterQuarantinedItems(entry.items);
      if (filtered.length !== entry.items.length) {
        this.l1Cache.set(cacheKey, { ...entry, items: filtered });
      }
    }

    if (this.sql) {
      try {
        const atIso = new Date(this.clock.now()).toISOString();
        await this.sql`
          insert into platform.external_rec_quarantine (key, kind, reason, quarantined_at)
          values (${clean}, ${kind}, ${reason.slice(0, 240)}, ${atIso}::timestamptz)
          on conflict (key) do update set reason = excluded.reason, quarantined_at = excluded.quarantined_at
        `;
      } catch {
        // Ignore L2 errors; in-memory quarantine remains enforced.
      }
    }
  }

  resetBreaker(providerId: ExternalRecProviderId): void {
    this.breakers.get(providerId)?.reset();
  }

  clearCache(): void {
    this.l1Cache.clear();
  }

  getHealthSnapshots(): Record<string, { breaker: BreakerSnapshot; aimd: AimdSnapshot }> {
    const out: Record<string, { breaker: BreakerSnapshot; aimd: AimdSnapshot }> = {};
    for (const provider of this.providers) {
      const breaker = this.breakers.get(provider.id);
      const aimd = this.aimds.get(provider.id);
      if (breaker && aimd) {
        out[provider.id] = {
          breaker: breaker.snapshot(),
          aimd: aimd.snapshot(),
        };
      }
    }
    return out;
  }

  async query(opts: ExternalRecQueryOptions): Promise<CompositeExternalRecResult> {
    if (!canJoin(opts.memberAge)) {
      return {
        ok: false,
        items: [],
        cacheHit: false,
        staleServed: false,
        providersCalled: [],
        rejectedCount: 0,
        blockedReason: "age_ineligible",
      };
    }
    const isMinor = !canBeMatched(opts.memberAge);
    if (!externalRecAllowedInApp(opts.appId, opts.kind)) {
      return {
        ok: false,
        items: [],
        cacheHit: false,
        staleServed: false,
        providersCalled: [],
        rejectedCount: 0,
        blockedReason: "app_kind_disallowed",
      };
    }

    if (isMinor && opts.kind !== "ExtPublicMunicipalEvent") {
      return {
        ok: false,
        items: [],
        cacheHit: false,
        staleServed: false,
        providersCalled: [],
        rejectedCount: 0,
        blockedReason: "minor_external_kind_disallowed",
      };
    }

    const sanitized = buildSanitizedExternalQuery({
      city: opts.city,
      domain: opts.domain,
      kind: opts.kind,
      candidateTags: opts.candidateTags,
      category: opts.category,
      isMinor,
      limit: opts.limit,
      memberName: opts.memberName,
      memberPhone: opts.memberPhone,
      memberEmail: opts.memberEmail,
      memberNeighborhood: opts.memberNeighborhood,
      privateFacts: opts.privateFacts,
      excludedEmployers: opts.excludedEmployers,
    });
    if (!sanitized.ok) {
      return {
        ok: false,
        items: [],
        cacheHit: false,
        staleServed: false,
        providersCalled: [],
        rejectedCount: 0,
        blockedReason: sanitized.reason,
      };
    }

    const query = sanitized.query;
    const cacheKey = buildCacheKey(opts.appId, query);
    const now = this.clock.now();

    await this.refreshQuarantineFromPg();

    const cached = this.readL1(cacheKey) ?? (await this.readL2(cacheKey));
    if (cached && now < cached.expiresAt) {
      const finalItems = this.applyCallerFilters(cached.items, opts, query);
      return {
        ok: true,
        items: finalItems,
        cacheHit: true,
        staleServed: false,
        providersCalled: [],
        rejectedCount: 0,
      };
    }

    let pending = this.inFlight.get(cacheKey);
    if (!pending) {
      pending = this.fetchAndScreen(cacheKey, query, opts, isMinor, cached);
      this.inFlight.set(cacheKey, pending);
      pending.finally(() => {
        if (this.inFlight.get(cacheKey) === pending) {
          this.inFlight.delete(cacheKey);
        }
      });
    }

    const result = await pending;
    const finalItems = this.applyCallerFilters(result.items, opts, query);

    if (result.staleServed) {
      return {
        ok: true,
        items: finalItems,
        cacheHit: true,
        staleServed: true,
        providersCalled: result.providersCalled,
        rejectedCount: result.rejectedCount,
        ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
      };
    }

    if (result.providersCalled.length === 0 && cached && opts.allowStaleOnError !== false && now <= cached.staleUntil) {
      return {
        ok: true,
        items: this.applyCallerFilters(cached.items, opts, query),
        cacheHit: true,
        staleServed: true,
        providersCalled: [],
        rejectedCount: result.rejectedCount,
        ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
      };
    }

    if (result.blockedReason && finalItems.length === 0 && cached && opts.allowStaleOnError !== false && now <= cached.staleUntil) {
      return {
        ok: true,
        items: this.applyCallerFilters(cached.items, opts, query),
        cacheHit: true,
        staleServed: true,
        providersCalled: result.providersCalled,
        rejectedCount: result.rejectedCount,
        blockedReason: result.blockedReason,
      };
    }

    return {
      ok: finalItems.length > 0 || !result.blockedReason,
      items: finalItems,
      cacheHit: false,
      staleServed: false,
      providersCalled: result.providersCalled,
      rejectedCount: result.rejectedCount,
      ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
    };
  }

  private async fetchAndScreen(
    cacheKey: string,
    query: SanitizedExternalQuery,
    opts: ExternalRecQueryOptions,
    isMinor: boolean,
    staleFallback: CacheEntry | null,
  ): Promise<CacheEntry & { rejectedCount: number; staleServed: boolean; blockedReason?: string }> {
    const now = this.clock.now();
    const eligible = this.providers.filter((provider) => {
      if (!provider.supportedDomains.includes(query.domain)) return false;
      if (!provider.supportedKinds.includes(query.kind)) return false;
      if (isMinor && !provider.allowsMinors) return false;
      if (!provider.isConfigured(this.env)) return false;
      return true;
    });

    const ctx: ExternalRecFetchContext = {
      clock: this.clock,
      fetchImpl: this.fetchImpl,
      allowLiveNetwork: this.allowLiveNetwork,
      timeoutMs: this.defaultTimeoutMs,
      maxResponseBytes: this.defaultMaxResponseBytes,
      userAgent: this.userAgent,
      env: this.env,
    };

    const accepted: ExternalRecommendation[] = [];
    const seenSimHashes: bigint[] = [];
    const providersCalled: ExternalRecProviderId[] = [];
    let rejectedCount = 0;
    let blockedReason: string | undefined;
    let minTtlMs = 6 * 3_600_000;
    let maxStaleMs = 12 * 3_600_000;

    for (const provider of eligible) {
      const compliance = evaluateComplianceGate({
        mode: provider.pacing.complianceMode,
        env: this.runtimeEnv,
        hasHitlApproval: opts.hitlSyndicatedApproved ?? (this.env.NETWORK_EXTERNAL_SYNDICATED_HITL_APPROVED === "1"),
        hasRecordedConsent: true,
        officialApiApproved: true,
        recipientIsMinor: isMinor && !provider.allowsMinors,
      });
      if (!compliance.allowed) {
        blockedReason ??= compliance.code;
        continue;
      }

      const breaker = this.breakers.get(provider.id)!;
      const breakerCheck = breaker.canDispatch();
      if (!breakerCheck.allowed) {
        blockedReason ??= breakerCheck.reason ?? "circuit_open";
        continue;
      }

      const aimd = this.aimds.get(provider.id)!;
      const aimdCheck = aimd.canDispatch();
      if (!aimdCheck.allowed) {
        blockedReason ??= "aimd_backoff";
        continue;
      }

      const gcraSpecs = buildHierarchySpecs({
        platform: {
          key: `ext:${provider.id}`,
          limit: provider.pacing.providerLimitPerHour,
          windowMs: 3_600_000,
          burst: provider.pacing.burst,
        },
        campaign: {
          key: `ext:${provider.id}:${query.city}`,
          limit: provider.pacing.cityLimitPerHour,
          windowMs: 3_600_000,
          burst: Math.min(provider.pacing.burst, 2),
        },
      });
      const gcraDecision = this.gcra.tryReserve(gcraSpecs);
      if (!gcraDecision.allowed) {
        blockedReason ??= "gcra_rate_limited";
        continue;
      }

      const startMs = this.clock.now();
      let result;
      try {
        result = await provider.fetchCandidates(query, ctx);
      } catch (err) {
        const latencyMs = Math.max(0, this.clock.now() - startMs);
        breaker.recordDelivery({ ok: false, status: 503 });
        aimd.record({
          ok: false,
          status: 503,
          latencyMs,
          retryAfterMs: fullJitterDelayMs(`${provider.id}:${query.city}`, 1, 2_000, 30_000),
        });
        blockedReason = err instanceof Error ? err.message : "provider_fetch_error";
        continue;
      }

      providersCalled.push(provider.id);
      const latencyMs = Math.max(0, this.clock.now() - startMs);

      if (result.captchaOrBlockDetected) {
        breaker.recordSafetySignal({
          kind: "manual_kill",
          active: true,
          reason: "captcha_or_block_detected",
        });
        aimd.record({
          ok: false,
          status: result.status || 403,
          latencyMs,
          retryAfterHeader: result.retryAfterHeader,
          retryAfterMs: 1_800_000,
        });
        blockedReason = "captcha_or_block_detected";
        continue;
      }

      if (!result.ok) {
        const status = result.status || 503;
        breaker.recordDelivery({ ok: false, status });
        aimd.record({
          ok: false,
          status,
          latencyMs,
          retryAfterHeader: result.retryAfterHeader,
          rateLimitRemaining: result.rateLimitRemaining,
          rateLimitLimit: result.rateLimitLimit,
          retryAfterMs: status === 429 || status >= 500
            ? fullJitterDelayMs(`${provider.id}:${query.city}`, 1, 1_500, 60_000)
            : undefined,
        });
        blockedReason = result.errorReason ?? `http_${status}`;
        continue;
      }

      breaker.recordDelivery({ ok: true, status: result.status || 200 });
      aimd.record({
        ok: true,
        status: result.status || 200,
        latencyMs,
        rateLimitRemaining: result.rateLimitRemaining,
        rateLimitLimit: result.rateLimitLimit,
      });

      minTtlMs = Math.min(minTtlMs, provider.pacing.cacheTtlMs);
      maxStaleMs = Math.max(maxStaleMs, provider.pacing.staleWhileRevalidateMs);

      for (const candidate of result.candidates) {
        if (candidate.kind !== query.kind) {
          rejectedCount += 1;
          continue;
        }
        const screened = screenExternalRecommendation(candidate, query.city, this.clock, {
          quarantinedIds: this.quarantinedIds,
          quarantinedDomains: this.quarantinedDomains,
          recentSimHashes: seenSimHashes,
        });
        if (!screened.ok) {
          rejectedCount += 1;
          continue;
        }
        if (this.quarantinedSimHashes.has(screened.rec.simHashHex.toLowerCase())) {
          rejectedCount += 1;
          continue;
        }
        seenSimHashes.push(screened.simHash);
        accepted.push(screened.rec);
      }
    }

    const entry: CacheEntry = {
      items: accepted,
      fetchedAt: now,
      expiresAt: now + minTtlMs,
      staleUntil: now + minTtlMs + maxStaleMs,
      providersCalled,
    };

    if (accepted.length > 0) {
      this.writeL1(cacheKey, entry);
      await this.writeL2(cacheKey, query, entry);
    } else if (staleFallback && opts.allowStaleOnError !== false && now <= staleFallback.staleUntil) {
      return { ...staleFallback, providersCalled, rejectedCount, staleServed: true, blockedReason };
    }

    return { ...entry, rejectedCount, staleServed: false, blockedReason };
  }

  private filterQuarantinedItems(items: readonly ExternalRecommendation[]): ExternalRecommendation[] {
    return items.filter((item) => {
      if (this.quarantinedIds.has(item.id)) return false;
      if (this.quarantinedSimHashes.has(item.simHashHex.toLowerCase())) return false;
      try {
        const host = new URL(item.url).hostname.toLowerCase();
        if (this.quarantinedDomains.has(host)) return false;
      } catch {
        return false;
      }
      return true;
    });
  }

  private applyCallerFilters(
    items: readonly ExternalRecommendation[],
    opts: ExternalRecQueryOptions,
    query: SanitizedExternalQuery,
  ): ExternalRecommendation[] {
    const nowMs = this.clock.now();
    let filtered = this.filterQuarantinedItems(items).filter((rec) =>
      externalRecAllowedForAge(rec.kind, rec.audienceCeiling, rec.vettedAllAges, opts.memberAge),
    );
    if (EVENT_REC_KINDS.has(opts.kind)) {
      filtered = filtered.filter((rec) => rec.startsAt === undefined || rec.startsAt > nowMs);
      if (opts.redLines) {
        filtered = filtered.filter((rec) => eventPassesRedLines(rec, opts.redLines, opts.city));
      }
    }
    if (opts.kind === "ExtJobOrGig" && opts.excludedEmployers && opts.excludedEmployers.length > 0) {
      filtered = filterExcludedEmployers(filtered, opts.excludedEmployers);
    }
    if (opts.kind !== "ExtJobOrGig" && opts.maxBudgetCents !== undefined && Number.isFinite(opts.maxBudgetCents)) {
      const cap = opts.maxBudgetCents;
      filtered = filtered.filter((rec) => rec.priceCents === undefined || rec.priceCents === null || rec.priceCents <= cap);
    }
    if (opts.kind === "ExtClassifiedExchange") {
      filtered = filtered.map((rec) => {
        if (rec.provider !== "local_exchange_deeplink") return rec;
        const nextUrl = parameterizeLocalExchangeUrl(rec.url, {
          city: opts.city,
          category: opts.category,
          neighborhood: opts.memberNeighborhood,
          maxBudgetCents: opts.maxBudgetCents,
          publicTags: query.publicTags,
        });
        return nextUrl === rec.url ? rec : { ...rec, url: nextUrl };
      });
    }
    return rankExternalRecommendations(filtered, opts, nowMs, query.limit);
  }

  private readL1(cacheKey: string): CacheEntry | null {
    const entry = this.l1Cache.get(cacheKey);
    if (!entry) return null;
    this.l1Cache.delete(cacheKey);
    this.l1Cache.set(cacheKey, entry);
    return entry;
  }

  private writeL1(cacheKey: string, entry: CacheEntry): void {
    if (this.l1Cache.has(cacheKey)) {
      this.l1Cache.delete(cacheKey);
    } else if (this.l1Cache.size >= this.maxCacheEntries) {
      const oldest = this.l1Cache.keys().next().value;
      if (oldest !== undefined) this.l1Cache.delete(oldest);
    }
    this.l1Cache.set(cacheKey, entry);
  }

  private async readL2(cacheKey: string): Promise<CacheEntry | null> {
    if (!this.sql) return null;
    try {
      const rows = (await this.sql`
        select items, fetched_at, expires_at
        from platform.external_rec_cache
        where cache_key = ${cacheKey}
        limit 1
      `) as Array<{ items: unknown; fetched_at: Date | string; expires_at: Date | string }>;
      const row = rows[0];
      if (!row || !Array.isArray(row.items)) return null;
      const fetchedAt = new Date(row.fetched_at).getTime();
      const expiresAt = new Date(row.expires_at).getTime();
      const entry: CacheEntry = {
        items: row.items as ExternalRecommendation[],
        fetchedAt,
        expiresAt,
        staleUntil: expiresAt + 12 * 3_600_000,
        providersCalled: [],
      };
      this.writeL1(cacheKey, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private async writeL2(cacheKey: string, query: SanitizedExternalQuery, entry: CacheEntry): Promise<void> {
    if (!this.sql) return;
    try {
      const fetchedIso = new Date(entry.fetchedAt).toISOString();
      const expiresIso = new Date(entry.expiresAt).toISOString();
      const providerLabel = entry.providersCalled[0] ?? "composite";
      await this.sql`
        insert into platform.external_rec_cache (
          cache_key, city, domain, provider, audience_ceiling, items, fetched_at, expires_at
        ) values (
          ${cacheKey},
          ${query.city},
          ${query.domain},
          ${providerLabel},
          ${toDbAudienceCeiling(query.audienceCeiling)},
          ${JSON.stringify(entry.items)}::jsonb,
          ${fetchedIso}::timestamptz,
          ${expiresIso}::timestamptz
        )
        on conflict (cache_key) do update set
          items = excluded.items,
          fetched_at = excluded.fetched_at,
          expires_at = excluded.expires_at
      `;
    } catch {
      // Ignore L2 persistence failures; L1 cache remains valid.
    }
  }

  private async refreshQuarantineFromPg(): Promise<void> {
    if (!this.sql) return;
    try {
      const rows = (await this.sql`
        select key, kind from platform.external_rec_quarantine
      `) as Array<{ key: string; kind: QuarantineKind }>;
      for (const row of rows) {
        if (row.kind === "rec_id") this.quarantinedIds.add(row.key);
        else if (row.kind === "simhash") this.quarantinedSimHashes.add(row.key.toLowerCase());
        else if (row.kind === "domain") this.quarantinedDomains.add(row.key.toLowerCase());
      }
    } catch {
      // Ignore if quarantine table is absent in standalone environments.
    }
  }
}
