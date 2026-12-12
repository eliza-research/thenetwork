import { createHash } from "node:crypto";
import { getCity } from "../../../packages/core/src/cities.ts";
import { RealClock, type Clock } from "../../../packages/core/src/clock.ts";
import { localParts } from "../../../packages/core/src/time.ts";
import {
  AnalyticsEngine,
  detectAnomalies,
  evaluateSafetyInvariants,
  exportScrubbedCsv,
} from "../../../packages/core/src/analytics/engine.ts";
import type {
  AnalyticsFilter,
  AnomalyAlert,
  AttributionModel,
  AttributionRow,
  CohortMatrix,
  FunnelEvent,
  FunnelResult,
  FunnelStage,
  MemberLifecycleRecord,
  OutreachHeatmap,
  OutreachTelemetryRecord,
  SafetyInvariantCounters,
  SliceQuery,
  SliceResult,
  TimeSeriesPoint,
} from "../../../packages/core/src/analytics/types.ts";
import { MemoryHotCache } from "../../../packages/core/src/analytics/cache.ts";
import {
  LocalFsTrajectoryBlobStore,
  MemoryTrajectoryBlobStore,
  MemoryTrajectoryManifestStore,
  PgTrajectoryManifestStore,
  trajectoryBlobStoreFromEnv,
} from "../../../packages/core/src/trajectory/blob-store.ts";
import {
  MemoryTrajectoryKeyRing,
  PgTrajectoryKeyRing,
} from "../../../packages/core/src/trajectory/keyring.ts";
import type {
  DecryptedTrajectorySpan,
  TrajectoryApp,
  TrajectoryBlobStore,
  TrajectoryKeyRing,
  TrajectoryManifestRow,
  TrajectoryManifestStore,
  TrajectoryQuery,
  TrajectorySpan,
  TrajectoryStorageDriver,
} from "../../../packages/core/src/trajectory/types.ts";
import { BufferedTrajectoryWriter } from "../../../packages/core/src/trajectory/writer.ts";
import type { UnifiedFunnelEvent } from "../../../packages/sim/src/unifiedWorld.ts";
import { supplyDemandCellReportable } from "../../../packages/core/src/generated/marketingPolicy.ts";
import { marketingCityTimezone } from "./cities.ts";
import { isDeployedEnvironment } from "./compliance-runtime.ts";
import type { NetworkCoreBridge } from "./network-bridge.ts";
import type { AnalyticsRollupRecord, MarketingStore } from "./store.ts";

export interface SupplyDemandCell {
  readonly city: string;
  readonly lane: string;
  readonly supply: number | null;
  readonly demand: number | null;
  readonly suppressed: boolean;
}

const SAFETY_ROLLUP_KEY = "safety:counters";
import { outreachTelemetryTime, type AttributionEvent, type BrandAppId, type OutreachMessage } from "./types.ts";

function mapAttributionToFunnelStage(kind: AttributionEvent["eventKind"]): FunnelStage | null {
  switch (kind) {
    case "outreach_sent":
      return "outreach_sent";
    case "outreach_replied":
    case "link_click":
      return "link_click";
    case "site_visit":
    case "qr_scan":
    case "video_view":
      return "site_visit";
    case "cta_triggered":
    case "signup_started":
      return "cta_triggered";
    case "signup_verified_adult":
      return "signup_verified";
    case "onboarding_completed":
      return "onboarding_completed";
    case "first_proposal_received":
    case "first_match_accepted":
    case "t3_match_verified":
    case "intro_or_hire_unlocked":
      return "first_proposal";
    case "irl_meeting_confirmed":
      return "first_irl_meeting";
    case "second_meetup_retained":
      return "retained_d30";
    default:
      return null;
  }
}

function mapSimStageToFunnelStage(stage: UnifiedFunnelEvent["stage"]): FunnelStage | null {
  switch (stage) {
    case "outreach_sent":
      return "outreach_sent";
    case "prospect_reply":
    case "link_click":
      return "link_click";
    case "site_visit":
    case "qr_scan":
      return "site_visit";
    case "signup_started":
      return "cta_triggered";
    case "signup_verified_adult":
      return "signup_verified";
    case "first_match_accepted":
      return "first_proposal";
    case "irl_meeting_confirmed":
      return "first_irl_meeting";
    case "second_meetup_retained":
      return "retained_d30";
    default:
      return null;
  }
}

function isPgSchemaMissingError(err: unknown): boolean {
  const code = (err as { code?: string; errno?: string } | null)?.code;
  if (code === "42P01" || code === "3F000" || code === "42883") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("does not exist");
}

class ResilientTrajectoryManifestStore implements TrajectoryManifestStore {
  private readonly pg: PgTrajectoryManifestStore | null;
  private readonly mem = new MemoryTrajectoryManifestStore();
  private pgAvailable: boolean;

  constructor(pg: PgTrajectoryManifestStore | null) {
    this.pg = pg;
    this.pgAvailable = pg !== null;
  }

  async insertBatch(rows: readonly TrajectoryManifestRow[]): Promise<void> {
    await this.mem.insertBatch(rows);
    if (this.pg && this.pgAvailable) {
      try {
        await this.pg.insertBatch(rows);
      } catch (err) {
        if (isPgSchemaMissingError(err)) this.pgAvailable = false;
      }
    }
  }

  async query(filter: TrajectoryQuery): Promise<TrajectoryManifestRow[]> {
    if (this.pg && this.pgAvailable) {
      try {
        const pgRows = await this.pg.query(filter);
        if (pgRows.length > 0) return pgRows;
      } catch (err) {
        if (isPgSchemaMissingError(err)) this.pgAvailable = false;
      }
    }
    return this.mem.query(filter);
  }

  async getByTraceId(appId: TrajectoryApp, traceId: string): Promise<TrajectoryManifestRow | undefined> {
    if (this.pg && this.pgAvailable) {
      try {
        const row = await this.pg.getByTraceId(appId, traceId);
        if (row) return row;
      } catch (err) {
        if (isPgSchemaMissingError(err)) this.pgAvailable = false;
      }
    }
    return this.mem.getByTraceId(appId, traceId);
  }
}

/**
 * Convert an epoch timestamp to the city's local weekday and hour using the
 * repository-wide Mon=0..Sun=6 convention (`localParts().weekday` and `HeatmapGrid`).
 */
export function toCityLocalDayHour(tsMs: number, city: string): { dayOfWeek: number; hour: number } {
  const normalized = city.trim().toLowerCase();
  const tz = marketingCityTimezone(normalized) ?? getCity(normalized)?.tz;
  if (!tz) {
    const d = new Date(tsMs);
    return { dayOfWeek: (d.getUTCDay() + 6) % 7, hour: d.getUTCHours() };
  }
  try {
    const parts = localParts(tsMs, tz);
    return { dayOfWeek: parts.weekday, hour: parts.hour };
  } catch {
    const d = new Date(tsMs);
    return { dayOfWeek: (d.getUTCDay() + 6) % 7, hour: d.getUTCHours() };
  }
}

export class MarketingAnalyticsRuntime {
  readonly clock: Clock;
  readonly cache: MemoryHotCache;
  readonly trajectoryWriter: BufferedTrajectoryWriter;
  readonly manifestStore: TrajectoryManifestStore;
  readonly driver: TrajectoryStorageDriver;

  private readonly store: MarketingStore;
  private readonly liveEvents: FunnelEvent[] = [];
  private readonly liveEventIds = new Set<string>();
  private readonly liveOutreach: Array<OutreachTelemetryRecord & { _messageId?: string }> = [];
  private readonly liveMembers = new Map<string, MemberLifecycleRecord>();
  private safetyHydrated = false;
  private safetyRollupHydrated = false;
  private safetyRuntimeHydrated = false;
  private safetyHydration: Promise<void> | null = null;
  private readonly pendingSafety: SafetyInvariantCounters = { canaryLeaks: 0, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 };
  private pendingSafetyExtra = 0;
  private readonly safetyCounters: SafetyInvariantCounters = {
    canaryLeaks: 0,
    teenViolationContacts: 0,
    crossAppLeaks: 0,
    unverifiedAdultPayouts: 0,
  };
  private extraSafetyViolations = 0;
  private cacheEpoch = 0;
  private engineCache: {
    expiresAt: number;
    value: {
      engine: AnalyticsEngine;
      commitEntries: Array<{ campaignId: string; adapterId: string; amountCents: number; occurredAt: number; city?: string; appId?: string; desireLane?: string }>;
    };
  } | null = null;
  private engineInFlight: Promise<{
    engine: AnalyticsEngine;
    commitEntries: Array<{ campaignId: string; adapterId: string; amountCents: number; occurredAt: number; city?: string; appId?: string; desireLane?: string }>;
  }> | null = null;

  constructor(opts: {
    store: MarketingStore;
    clock?: Clock;
    env?: Record<string, string | undefined>;
  }) {
    this.store = opts.store;
    this.clock = opts.clock ?? opts.store.clock ?? new RealClock();
    this.cache = new MemoryHotCache({ clock: this.clock, maxEntries: 128 });
    const sql = opts.store.getSql();
    this.manifestStore = new ResilientTrajectoryManifestStore(
      sql ? new PgTrajectoryManifestStore(sql) : null,
    );

    const env = opts.env ?? process.env;
    const deployedEnv = isDeployedEnvironment(env);
    let blobStore: TrajectoryBlobStore;
    try {
      if (env.TRAJECTORY_STORAGE) {
        blobStore = trajectoryBlobStoreFromEnv(env);
      } else if (sql) {
        blobStore = new LocalFsTrajectoryBlobStore(env.TRAJECTORY_DIR ?? "runs/trajectories");
      } else {
        blobStore = new MemoryTrajectoryBlobStore();
      }
    } catch {
      blobStore = new MemoryTrajectoryBlobStore();
    }
    this.driver = blobStore.kind;
    const configuredMasterKey =
      env.TRAJECTORY_MASTER_KEY?.trim() ||
      (env.PLATFORM_HASH_KEY?.trim()
        ? createHash("sha256")
            .update(`marketing-trajectory:${env.PLATFORM_HASH_KEY.trim()}`)
            .digest("hex")
        : "");
    if (!configuredMasterKey && deployedEnv) {
      throw new Error(
        "TRAJECTORY_MASTER_KEY or PLATFORM_HASH_KEY must be configured in staging/production.",
      );
    }
    const masterKey =
      configuredMasterKey ||
      createHash("sha256")
        .update(
          `marketing-trajectory-dev:${env.MARKETING_TOKEN?.trim() || "local-dev"}`,
        )
        .digest("hex");
    const keyRing: TrajectoryKeyRing = sql
      ? new PgTrajectoryKeyRing({ sql, masterKey, clock: this.clock })
      : new MemoryTrajectoryKeyRing(masterKey);

    this.trajectoryWriter = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore: this.manifestStore,
      keyRing,
      clock: this.clock,
      workerId: "marketing-api",
      flushIntervalMs: 0,
      maxBatchSpans: 50,
    });
  }

  invalidateCache(): void {
    this.cacheEpoch += 1;
    this.cache.clear();
    this.engineCache = null;
    this.engineInFlight = null;
  }

  private async hydrateSafetyCounters(): Promise<void> {
    if (this.safetyHydrated) return;
    this.safetyHydration ??= this.hydrateFromStore().then(() => undefined).finally(() => { this.safetyHydration = null; });
    await this.safetyHydration;
  }

  async hydrateFromStore(): Promise<{ safetyCountersRestored: boolean }> {
    if (this.safetyHydrated) return { safetyCountersRestored: false };
    let restored = false;
    const readCount = (val: unknown): number =>
      typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;

    if (typeof this.store.getAnalyticsRollup !== "function") this.safetyRollupHydrated = true;
    if (!this.safetyRollupHydrated && typeof this.store.getAnalyticsRollup === "function") {
      try {
        const existing = await this.store.getAnalyticsRollup(SAFETY_ROLLUP_KEY);
        this.safetyRollupHydrated = true;
        if (existing?.metrics) {
          const m = existing.metrics;
          this.safetyCounters.canaryLeaks = Math.max(this.safetyCounters.canaryLeaks - this.pendingSafety.canaryLeaks, readCount(m.canaryLeaks)) + this.pendingSafety.canaryLeaks;
          this.safetyCounters.teenViolationContacts = Math.max(this.safetyCounters.teenViolationContacts - this.pendingSafety.teenViolationContacts, readCount(m.teenViolationContacts)) + this.pendingSafety.teenViolationContacts;
          this.safetyCounters.crossAppLeaks = Math.max(this.safetyCounters.crossAppLeaks - this.pendingSafety.crossAppLeaks, readCount(m.crossAppLeaks)) + this.pendingSafety.crossAppLeaks;
          this.safetyCounters.unverifiedAdultPayouts = Math.max(this.safetyCounters.unverifiedAdultPayouts - this.pendingSafety.unverifiedAdultPayouts, readCount(m.unverifiedAdultPayouts)) + this.pendingSafety.unverifiedAdultPayouts;
          this.extraSafetyViolations = Math.max(this.extraSafetyViolations - this.pendingSafetyExtra, readCount(m.extraSafetyViolations)) + this.pendingSafetyExtra;
          restored = true;
        }
      } catch {
        // Ignore transient hydration errors in standalone mode.
      }
    }

    let saved: (Partial<SafetyInvariantCounters> & { extraSafetyViolations?: number }) | null = null;
    if (!this.safetyRuntimeHydrated) {
      try {
        saved = await this.store.getRuntimeState<Partial<SafetyInvariantCounters> & { extraSafetyViolations?: number }>("analytics:safety_counters");
        this.safetyRuntimeHydrated = true;
      } catch {
        saved = null;
      }
    }
    if (saved && typeof saved === "object") {
      this.safetyCounters.canaryLeaks = Math.max(this.safetyCounters.canaryLeaks - this.pendingSafety.canaryLeaks, readCount(saved.canaryLeaks)) + this.pendingSafety.canaryLeaks;
      this.safetyCounters.teenViolationContacts = Math.max(this.safetyCounters.teenViolationContacts - this.pendingSafety.teenViolationContacts, readCount(saved.teenViolationContacts)) + this.pendingSafety.teenViolationContacts;
      this.safetyCounters.crossAppLeaks = Math.max(this.safetyCounters.crossAppLeaks - this.pendingSafety.crossAppLeaks, readCount(saved.crossAppLeaks)) + this.pendingSafety.crossAppLeaks;
      this.safetyCounters.unverifiedAdultPayouts = Math.max(this.safetyCounters.unverifiedAdultPayouts - this.pendingSafety.unverifiedAdultPayouts, readCount(saved.unverifiedAdultPayouts)) + this.pendingSafety.unverifiedAdultPayouts;
      this.extraSafetyViolations = Math.max(this.extraSafetyViolations - this.pendingSafetyExtra, readCount(saved.extraSafetyViolations)) + this.pendingSafetyExtra;
      restored = true;
    }

    this.safetyHydrated = this.safetyRollupHydrated && this.safetyRuntimeHydrated;
    const pendingTotal = this.pendingSafetyExtra + Object.values(this.pendingSafety).reduce((sum, n) => sum + n, 0);
    if (this.safetyHydrated && pendingTotal > 0) {
      for (const key of Object.keys(this.pendingSafety) as Array<keyof SafetyInvariantCounters>) this.pendingSafety[key] = 0;
      this.pendingSafetyExtra = 0;
      this.persistSafetyCounters();
    }
    if (restored) {
      this.invalidateCache();
    }
    return { safetyCountersRestored: restored };
  }

  private persistSafetyCounters(): void {
    if (typeof this.store.upsertAnalyticsRollup === "function") {
      void this.store
        .upsertAnalyticsRollup({
          rollupKey: SAFETY_ROLLUP_KEY,
          rollupKind: "safety",
          bucketDay: new Date(this.clock.now()).toISOString().slice(0, 10),
          metrics: {
            ...this.safetyCounters,
            extraSafetyViolations: this.extraSafetyViolations,
            total: this.totalSafetyViolationsSync(),
          },
        })
        .catch(() => undefined);
    }
    void this.store
      .setRuntimeState("analytics:safety_counters", {
        ...this.safetyCounters,
        extraSafetyViolations: this.extraSafetyViolations,
      })
      .catch(() => undefined);
  }

  private totalSafetyViolationsSync(): number {
    return (
      this.safetyCounters.canaryLeaks +
      this.safetyCounters.teenViolationContacts +
      this.safetyCounters.crossAppLeaks +
      this.safetyCounters.unverifiedAdultPayouts +
      this.extraSafetyViolations
    );
  }

  recordSafetyEvent(
    kind:
      | "canary_leak"
      | "teen_violation"
      | "cross_app_leak"
      | "unverified_adult_payout"
      | "ftc_violation"
      | "stop_violation",
    delta = 1,
  ): void {
    const n = Math.max(1, Math.floor(delta));
    if (kind === "canary_leak") { this.safetyCounters.canaryLeaks += n; if (!this.safetyHydrated) this.pendingSafety.canaryLeaks += n; }
    else if (kind === "teen_violation") { this.safetyCounters.teenViolationContacts += n; if (!this.safetyHydrated) this.pendingSafety.teenViolationContacts += n; }
    else if (kind === "cross_app_leak") { this.safetyCounters.crossAppLeaks += n; if (!this.safetyHydrated) this.pendingSafety.crossAppLeaks += n; }
    else if (kind === "unverified_adult_payout") { this.safetyCounters.unverifiedAdultPayouts += n; if (!this.safetyHydrated) this.pendingSafety.unverifiedAdultPayouts += n; }
    else { this.extraSafetyViolations += n; if (!this.safetyHydrated) this.pendingSafetyExtra += n; }
    if (this.safetyHydrated) this.persistSafetyCounters();
    this.invalidateCache();
  }

  recordSafetyViolation(
    kind:
      | "canary_leak"
      | "teen_violation"
      | "cross_app_leak"
      | "unverified_adult_payout"
      | "ftc_violation"
      | "stop_violation",
    delta = 1,
  ): void {
    this.recordSafetyEvent(kind, delta);
  }

  async getSafetyCounters(): Promise<SafetyInvariantCounters> {
    await this.hydrateSafetyCounters();
    return { ...this.safetyCounters };
  }

  async getSafetyViolationCount(): Promise<number> {
    await this.hydrateSafetyCounters();
    return this.totalSafetyViolationsSync();
  }

  ingestFunnelEvent(ev: FunnelEvent): void {
    if (this.liveEventIds.has(ev.eventId)) return;
    this.liveEventIds.add(ev.eventId);
    this.liveEvents.push(ev);
    if (this.liveEvents.length > 10_000) {
      const removed = this.liveEvents.splice(0, this.liveEvents.length - 10_000);
      for (const r of removed) this.liveEventIds.delete(r.eventId);
    }
    this.updateMemberLifecycle(this.liveMembers, ev);
    while (this.liveMembers.size > 10_000) {
      const oldest = this.liveMembers.keys().next().value;
      if (oldest === undefined) break;
      this.liveMembers.delete(oldest);
    }
    this.invalidateCache();
  }

  private updateMemberLifecycle(
    target: Map<string, MemberLifecycleRecord>,
    ev: FunnelEvent,
    extra?: { invitedByFriend?: boolean },
  ): void {
    if (
      ev.stage !== "signup_verified" &&
      ev.stage !== "onboarding_completed" &&
      ev.stage !== "first_proposal" &&
      ev.stage !== "first_irl_meeting" &&
      ev.stage !== "retained_d30"
    ) {
      return;
    }
    const channelLower = (ev.channel ?? "").trim().toLowerCase();
    const referralHit =
      extra?.invitedByFriend === true ||
      channelLower === "referral" ||
      channelLower === "friend_invite" ||
      channelLower === "bring_a_friend" ||
      channelLower === "vouch";
    let existing = target.get(ev.actorKey);
    if (!existing) {
      existing = {
        memberKey: ev.actorKey,
        appId: ev.appId,
        city: ev.city,
        desireLane: ev.desireLane,
        channel: ev.channel,
        campaignId: ev.campaignId,
        ageBand: ev.ageBand ?? "18+",
        ...(referralHit ? { invitedByFriend: true } : {}),
        joinedAt: ev.occurredAt,
        activeDays: [0],
      };
      target.set(ev.actorKey, existing);
    } else {
      if (referralHit) existing.invitedByFriend = true;
      if (ev.occurredAt < existing.joinedAt) {
        const shiftDays = Math.floor((existing.joinedAt - ev.occurredAt) / 86_400_000);
        existing.joinedAt = ev.occurredAt;
        existing.activeDays = [...new Set([0, ...existing.activeDays.map((d) => d + shiftDays)])];
      }
    }
    const dayOffset = Math.max(0, Math.floor((ev.occurredAt - existing.joinedAt) / 86_400_000));
    if (!existing.activeDays.includes(dayOffset)) {
      existing.activeDays.push(dayOffset);
    }
    if (ev.stage === "onboarding_completed") {
      existing.onboardingComplete = true;
    } else if (ev.stage === "first_proposal") {
      existing.firstProposalAt =
        existing.firstProposalAt === undefined
          ? ev.occurredAt
          : Math.min(existing.firstProposalAt, ev.occurredAt);
    } else if (ev.stage === "first_irl_meeting") {
      existing.firstMeetingAt =
        existing.firstMeetingAt === undefined
          ? ev.occurredAt
          : Math.min(existing.firstMeetingAt, ev.occurredAt);
      if (typeof ev.enjoyment === "number" && Number.isFinite(ev.enjoyment)) {
        existing.firstMeetingEnjoyment = ev.enjoyment;
      }
    } else if (ev.stage === "retained_d30") {
      if (!existing.activeDays.includes(Math.max(30, dayOffset))) {
        existing.activeDays.push(Math.max(30, dayOffset));
      }
    }
  }

  ingestSimFunnelEvent(ev: UnifiedFunnelEvent): void {
    const stage = mapSimStageToFunnelStage(ev.stage);
    if (!stage) return;
    this.ingestFunnelEvent({
      eventId: `sim-${ev.seq}`,
      actorKey: ev.memberId ?? ev.actorId ?? `sim-actor-${ev.seq}`,
      stage,
      occurredAt: ev.ts,
      appId: ev.app,
      city: ev.city,
      desireLane: ev.desireLane,
      channel: ev.platform,
      campaignId: ev.armId,
      isAdultVerified: ev.isAdultVerified,
      spendCents: ev.costCents,
    });
    if (ev.stage === "outreach_sent" || ev.stage === "prospect_reply" || ev.stage === "opt_out_stop") {
      const { dayOfWeek, hour } = toCityLocalDayHour(ev.ts, ev.city);
      this.ingestOutreachTelemetry({
        occurredAt: ev.ts,
        appId: ev.app,
        city: ev.city,
        channel: ev.platform,
        campaignId: ev.armId,
        localDayOfWeek: dayOfWeek,
        localHour: hour,
        sent: ev.stage === "outreach_sent" ? 1 : 0,
        delivered: ev.stage === "outreach_sent" ? 1 : 0,
        clicked: 0,
        replied: ev.stage === "prospect_reply" ? 1 : 0,
        converted: 0,
        stopped: ev.stage === "opt_out_stop" ? 1 : 0,
        bounced: 0,
        rateLimited429: 0,
      });
    }
  }

  ingestOutreachTelemetry(record: OutreachTelemetryRecord, messageId?: string): void {
    if (messageId && this.liveOutreach.some((r) => r._messageId === messageId)) return;
    this.liveOutreach.push(messageId ? { ...record, _messageId: messageId } : record);
    if (this.liveOutreach.length > 10_000) {
      this.liveOutreach.splice(0, this.liveOutreach.length - 10_000);
    }
    this.invalidateCache();
  }

  private async buildEngine(): Promise<{
    engine: AnalyticsEngine;
    commitEntries: Array<{ campaignId: string; adapterId: string; amountCents: number; occurredAt: number; city?: string; appId?: string; desireLane?: string }>;
  }> {
    const now = this.clock.now();
    if (this.engineCache && now < this.engineCache.expiresAt) {
      return this.engineCache.value;
    }
    if (this.engineInFlight) {
      return this.engineInFlight;
    }
    const startEpoch = this.cacheEpoch;
    const buildPromise = this.computeEngineSnapshot().then((value) => {
      if (this.cacheEpoch === startEpoch) {
        this.engineCache = { expiresAt: this.clock.now() + 5_000, value };
      }
      return value;
    }).finally(() => {
      if (this.engineInFlight === buildPromise) {
        this.engineInFlight = null;
      }
    });
    this.engineInFlight = buildPromise;
    return buildPromise;
  }

  private async computeEngineSnapshot(): Promise<{
    engine: AnalyticsEngine;
    commitEntries: Array<{ campaignId: string; adapterId: string; amountCents: number; occurredAt: number; city?: string; appId?: string; desireLane?: string }>;
  }> {
    const engine = new AnalyticsEngine({ clock: this.clock });
    const [attrEvents, outreachMsgs, budgetEntries, campaigns, agents] = await Promise.all([
      this.store.listAttributionEvents({ limit: 1_000 }),
      this.store.listOutreachMessages({ limit: 1_000, forAnalytics: true }),
      this.store.listBudgetEntries({ limit: 1_000 }),
      this.store.listCampaigns({ limit: 200 }),
      this.store.listAgents({ limit: 100 }),
    ]);
    const campaignById = new Map(campaigns.map((c) => [c.id, c]));
    const agentById = new Map(agents.map((a) => [a.id, a]));

    const persistedAttrIds = new Set(attrEvents.map((ev) => ev.id));
    const seenEventIds = new Set<string>();
    const funnelEvents: FunnelEvent[] = [];
    const members = new Map<string, MemberLifecycleRecord>();
    for (const [k, m] of this.liveMembers.entries()) {
      members.set(k, { ...m, activeDays: [...m.activeDays] });
    }

    for (const ev of this.liveEvents) {
      const baseId = ev.eventId.startsWith("attr:")
        ? ev.eventId.slice(5)
        : ev.eventId.startsWith("wh-")
          ? ev.eventId
          : ev.eventId;
      if (persistedAttrIds.has(baseId) || persistedAttrIds.has(ev.eventId)) continue;
      if (seenEventIds.has(ev.eventId)) continue;
      seenEventIds.add(ev.eventId);
      funnelEvents.push(ev);
    }

    for (const ev of attrEvents) {
      const stage = mapAttributionToFunnelStage(ev.eventKind);
      if (!stage) continue;
      const occurredAt = Date.parse(ev.createdAt) || this.clock.now();
      const count = Math.max(1, Math.min(20, ev.count));
      const baseActor =
        typeof ev.metadata.actorKey === "string" && ev.metadata.actorKey.trim()
          ? ev.metadata.actorKey.trim()
          : `attr-${ev.id}`;
      const channel =
        typeof ev.metadata.channel === "string" && ev.metadata.channel.trim()
          ? ev.metadata.channel.trim()
          : ev.qrBatchCode
            ? "qr"
            : "web";
      const enjoyment =
        typeof ev.metadata.enjoyment === "number" && Number.isFinite(ev.metadata.enjoyment)
          ? ev.metadata.enjoyment
          : undefined;
      const entrySurface =
        typeof ev.metadata.entrySurface === "string" ? ev.metadata.entrySurface.trim().toLowerCase() : "";
      const utmSource =
        typeof ev.metadata.utmSource === "string" ? ev.metadata.utmSource.trim().toLowerCase() : "";
      const invitedByFriend =
        ev.metadata.invitedByFriend === true ||
        entrySurface === "referral" ||
        entrySurface === "bring_a_friend" ||
        entrySurface === "vouch" ||
        utmSource === "bring_a_friend_qr" ||
        utmSource === "friend_referral" ||
        channel.toLowerCase() === "referral";
      for (let i = 0; i < count; i += 1) {
        const eventId = `${ev.id}-${i}`;
        if (seenEventIds.has(eventId)) continue;
        seenEventIds.add(eventId);
        const fe: FunnelEvent = {
          eventId,
          actorKey: count === 1 ? baseActor : `${baseActor}-${i}`,
          stage,
          occurredAt,
          appId: ev.appId,
          city: ev.city,
          desireLane: ev.desireLane ?? undefined,
          channel,
          campaignId: ev.campaignId,
          isAdultVerified: ev.eventKind === "signup_verified_adult" ? true : undefined,
          enjoyment,
        };
        funnelEvents.push(fe);
        this.updateMemberLifecycle(members, fe, { invitedByFriend });
      }
    }

    const commitEntries = budgetEntries
      .filter((b) => b.entryType === "commit" || b.entryType === "refund")
      .map((b) => {
        const campaign = campaignById.get(b.campaignId);
        return {
          campaignId: b.campaignId,
          adapterId: b.adapterId,
          amountCents: b.entryType === "refund" ? -b.amountCents : b.amountCents,
          occurredAt: Date.parse(b.createdAt) || this.clock.now(),
          city: campaign?.city,
          appId: campaign?.appId,
          desireLane: campaign?.desireLane ?? undefined,
        };
      });

    const attrOutreachIds = new Set<string>();
    for (const ev of attrEvents) {
      if (typeof ev.metadata.outreachMessageId === "string" && ev.metadata.outreachMessageId.trim()) {
        attrOutreachIds.add(`${ev.eventKind}:${ev.metadata.outreachMessageId.trim()}`);
      }
    }
    const persistedOutreachIds = new Set(outreachMsgs.map((m) => m.id));
    const outreachRecords: OutreachTelemetryRecord[] = this.liveOutreach.filter(
      (rec) => !rec._messageId || !persistedOutreachIds.has(rec._messageId),
    );
    for (const msg of outreachMsgs) {
      const campaign = campaignById.get(msg.campaignId);
      const agent = agentById.get(msg.agentId);
      const resolvedAppId =
        campaign && campaign.appId !== "all"
          ? campaign.appId
          : agent?.appId ?? "ntwrk";
      const resolvedCity = campaign?.city ?? "nyc";
      outreachRecords.push(this.outreachMsgToRecord(msg, resolvedAppId, resolvedCity));
      const isSent =
        msg.status === "sent" ||
        msg.status === "delivered" ||
        msg.status === "replied" ||
        msg.status === "bounced";
      const ts = Date.parse(outreachTelemetryTime(msg)) || this.clock.now();
      if (isSent && !attrOutreachIds.has(`outreach_sent:${msg.id}`)) {
        const sentEventId = `outreach-sent:${msg.id}`;
        if (!seenEventIds.has(sentEventId)) {
          seenEventIds.add(sentEventId);
          funnelEvents.push({
            eventId: sentEventId,
            actorKey: msg.humanId,
            stage: "outreach_sent",
            occurredAt: ts,
            appId: resolvedAppId,
            city: resolvedCity,
            desireLane: campaign?.desireLane ?? undefined,
            channel: msg.channel,
            campaignId: msg.campaignId,
          });
        }
      }
      if (msg.status === "replied" && !attrOutreachIds.has(`outreach_replied:${msg.id}`)) {
        const repliedEventId = `outreach-replied:${msg.id}`;
        if (!seenEventIds.has(repliedEventId)) {
          seenEventIds.add(repliedEventId);
          funnelEvents.push({
            eventId: repliedEventId,
            actorKey: msg.humanId,
            stage: "link_click",
            occurredAt: ts,
            appId: resolvedAppId,
            city: resolvedCity,
            desireLane: campaign?.desireLane ?? undefined,
            channel: msg.channel,
            campaignId: msg.campaignId,
          });
        }
      }
    }

    engine.ingestEvents(funnelEvents);
    engine.ingestOutreach(outreachRecords);
    engine.ingestMembers([...members.values()]);
    return { engine, commitEntries };
  }

  private outreachMsgToRecord(
    msg: OutreachMessage,
    appId: BrandAppId = "ntwrk",
    city = "nyc",
  ): OutreachTelemetryRecord {
    const ts = Date.parse(outreachTelemetryTime(msg)) || this.clock.now();
    const { dayOfWeek, hour } = toCityLocalDayHour(ts, city);
    const isSent =
      msg.status === "sent" ||
      msg.status === "delivered" ||
      msg.status === "replied" ||
      msg.status === "bounced";
    return {
      occurredAt: ts,
      appId,
      city,
      channel: msg.channel,
      campaignId: msg.campaignId,
      personaId: msg.agentId,
      localDayOfWeek: dayOfWeek,
      localHour: hour,
      sent: isSent ? 1 : 0,
      delivered: msg.status === "delivered" || msg.status === "replied" ? 1 : 0,
      clicked: 0,
      replied: msg.status === "replied" ? 1 : 0,
      converted: 0,
      stopped: msg.status === "blocked_stop" ? 1 : 0,
      bounced: msg.status === "bounced" ? 1 : 0,
      rateLimited429: 0,
    };
  }

  async getFunnel(filter: AnalyticsFilter = {}): Promise<FunnelResult> {
    const key = `funnel:${JSON.stringify(filter)}`;
    const cached = await this.cache.get<FunnelResult>(key);
    if (cached) return cached;
    const { engine } = await this.buildEngine();
    const res = engine.computeFunnel(filter);
    await this.cache.set(key, res, 5_000);
    if (typeof this.store.upsertAnalyticsRollup === "function") {
      const bucketDay = new Date(this.clock.now()).toISOString().slice(0, 10);
      await this.store
        .upsertAnalyticsRollup({
          rollupKey: `funnel:${filter.city ?? "all"}:${filter.appId ?? "all"}:${bucketDay}`,
          rollupKind: "funnel",
          city: filter.city ?? null,
          appId: filter.appId ?? null,
          bucketDay,
          metrics: res as unknown as Record<string, unknown>,
        })
        .catch(() => undefined);
    }
    return res;
  }

  async getCohorts(filter: AnalyticsFilter = {}): Promise<CohortMatrix> {
    const key = `cohorts:${JSON.stringify(filter)}`;
    const cached = await this.cache.get<CohortMatrix>(key);
    if (cached) return cached;
    const { engine } = await this.buildEngine();
    const res = engine.computeCohortMatrix(filter);
    await this.cache.set(key, res, 5_000);
    return res;
  }

  async getAttribution(
    model: AttributionModel = "last_touch",
    filter: AnalyticsFilter = {},
  ): Promise<{ model: AttributionModel; rows: AttributionRow[] }> {
    const key = `attr:${model}:${JSON.stringify(filter)}`;
    const cached = await this.cache.get<{ model: AttributionModel; rows: AttributionRow[] }>(key);
    if (cached) return cached;
    const { engine, commitEntries } = await this.buildEngine();
    const baseRows = engine.computeAttribution(filter, model);
    const spendByCampaign = new Map<string, number>();
    for (const entry of commitEntries) {
      if (filter.campaignId && entry.campaignId !== filter.campaignId) continue;
      if (filter.city && entry.city !== filter.city) continue;
      if (filter.appId && filter.appId !== "all" && entry.appId !== filter.appId && entry.appId !== "all") continue;
      if (filter.desireLane && entry.desireLane !== filter.desireLane) continue;
      if (filter.fromMs !== undefined && entry.occurredAt < filter.fromMs) continue;
      if (filter.toMs !== undefined && entry.occurredAt > filter.toMs) continue;
      // Entries are newest-first, so a refund precedes its commit: sum signed, clamp once below.
      spendByCampaign.set(
        entry.campaignId,
        (spendByCampaign.get(entry.campaignId) ?? 0) + entry.amountCents,
      );
    }
    const indicesByCampaign = new Map<string, number[]>();
    for (let i = 0; i < baseRows.length; i += 1) {
      const row = baseRows[i];
      if (!row) continue;
      const list = indicesByCampaign.get(row.campaignId);
      if (list) list.push(i);
      else indicesByCampaign.set(row.campaignId, [i]);
    }
    const allocatedExtra = new Array<number>(baseRows.length).fill(0);
    for (const [cid, indices] of indicesByCampaign.entries()) {
      const totalExtra = Math.max(0, spendByCampaign.get(cid) ?? 0);
      if (totalExtra <= 0 || indices.length === 0) continue;
      const signupTotal = indices.reduce((sum, idx) => sum + (baseRows[idx]?.verifiedAdultSignups ?? 0), 0);
      const visitTotal = indices.reduce((sum, idx) => sum + (baseRows[idx]?.visits ?? 0), 0);
      let remaining = totalExtra;
      for (let k = 0; k < indices.length; k += 1) {
        const idx = indices[k];
        if (idx === undefined) continue;
        const row = baseRows[idx];
        if (!row) continue;
        let share: number;
        if (k === indices.length - 1) {
          share = remaining;
        } else {
          const weight =
            signupTotal > 0
              ? row.verifiedAdultSignups / signupTotal
              : visitTotal > 0
                ? row.visits / visitTotal
                : 1 / indices.length;
          share = Math.min(remaining, Math.round(totalExtra * weight));
        }
        allocatedExtra[idx] = share;
        remaining = Math.max(0, remaining - share);
      }
    }
    const rows = baseRows.map((row, idx) => {
      const extraSpend = allocatedExtra[idx] ?? 0;
      if (extraSpend <= 0) return row;
      const spendCents = row.spendCents + extraSpend;
      return {
        ...row,
        spendCents,
        cacCents: row.verifiedAdultSignups > 0 ? Math.round(spendCents / row.verifiedAdultSignups) : null,
        costPerMeetingCents: row.firstMeetings > 0 ? Math.round(spendCents / row.firstMeetings) : null,
      };
    });
    const res = { model, rows };
    await this.cache.set(key, res, 5_000);
    return res;
  }

  async getHeatmap(filter: AnalyticsFilter = {}): Promise<OutreachHeatmap> {
    const key = `heatmap:${JSON.stringify(filter)}`;
    const cached = await this.cache.get<OutreachHeatmap>(key);
    if (cached) return cached;
    const { engine } = await this.buildEngine();
    const res = engine.computeOutreachHeatmap(filter);
    await this.cache.set(key, res, 5_000);
    return res;
  }

  async getTimeSeries(
    granularity: "hour" | "day" | "week" = "day",
    filter: AnalyticsFilter = {},
  ): Promise<{
    granularity: "hour" | "day" | "week";
    series: {
      visits: TimeSeriesPoint[];
      signups: TimeSeriesPoint[];
      spendCents: TimeSeriesPoint[];
      cpaCents: TimeSeriesPoint[];
      meetings: TimeSeriesPoint[];
      stops: TimeSeriesPoint[];
    };
  }> {
    const cacheKey = `timeseries:${granularity}:${JSON.stringify(filter)}`;
    const cached = await this.cache.get<{
      granularity: "hour" | "day" | "week";
      series: {
        visits: TimeSeriesPoint[];
        signups: TimeSeriesPoint[];
        spendCents: TimeSeriesPoint[];
        cpaCents: TimeSeriesPoint[];
        meetings: TimeSeriesPoint[];
        stops: TimeSeriesPoint[];
      };
    }>(cacheKey);
    if (cached) return cached;
    const { engine, commitEntries } = await this.buildEngine();
    const toPoints = (slice: SliceResult): TimeSeriesPoint[] =>
      slice.rows.map((r) => ({
        ts: Date.parse(r.bucket.length === 10 ? `${r.bucket}T00:00:00.000Z` : r.bucket) || this.clock.now(),
        label: r.bucket,
        value: r.value,
      }));
    const visits = toPoints(engine.slice({ metric: "site_visits", granularity, filter }));
    const signups = toPoints(engine.slice({ metric: "verified_signups", granularity, filter }));
    const spendMap = new Map<string, number>();
    for (const p of toPoints(engine.slice({ metric: "spend_cents", granularity, filter }))) {
      spendMap.set(p.label, (spendMap.get(p.label) ?? 0) + p.value);
    }
    const bucketFor = (ms: number): string => {
      const iso = new Date(ms).toISOString();
      if (granularity === "hour") return `${iso.slice(0, 13)}:00Z`;
      if (granularity === "week") {
        const d = new Date(ms);
        const offset = (d.getUTCDay() + 6) % 7;
        return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset))
          .toISOString()
          .slice(0, 10);
      }
      return iso.slice(0, 10);
    };
    for (const entry of commitEntries) {
      if (filter.campaignId && entry.campaignId !== filter.campaignId) continue;
      if (filter.city && entry.city !== filter.city) continue;
      if (filter.appId && filter.appId !== "all" && entry.appId !== filter.appId && entry.appId !== "all") continue;
      if (filter.desireLane && entry.desireLane !== filter.desireLane) continue;
      if (filter.fromMs !== undefined && entry.occurredAt < filter.fromMs) continue;
      if (filter.toMs !== undefined && entry.occurredAt > filter.toMs) continue;
      const b = bucketFor(entry.occurredAt);
      spendMap.set(b, (spendMap.get(b) ?? 0) + entry.amountCents);
    }
    const spendCents: TimeSeriesPoint[] = [...spendMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, value]) => ({
        ts: Date.parse(label.length === 10 ? `${label}T00:00:00.000Z` : label) || this.clock.now(),
        label,
        value,
      }));
    const meetings = toPoints(engine.slice({ metric: "irl_meetings", granularity, filter }));
    const stops = toPoints(engine.slice({ metric: "stop_rate", granularity, filter }));
    const signupByLabel = new Map(signups.map((p) => [p.label, p.value]));
    const cpaCents: TimeSeriesPoint[] = spendCents.map((p) => {
      const s = signupByLabel.get(p.label) ?? 0;
      return {
        ts: p.ts,
        label: p.label,
        value: s > 0 ? Math.round(p.value / s) : 0,
      };
    });
    const out = {
      granularity,
      series: { visits, signups, spendCents, cpaCents, meetings, stops },
    };
    await this.cache.set(cacheKey, out, 5_000);
    return out;
  }

  async getAnomalies(filter: AnalyticsFilter = {}): Promise<{
    alerts: AnomalyAlert[];
    safety: SafetyInvariantCounters;
  }> {
    await this.hydrateSafetyCounters();
    const ts = await this.getTimeSeries("day", filter);
    const alerts: AnomalyAlert[] = [
      ...evaluateSafetyInvariants(this.safetyCounters, this.clock.now()),
      ...detectAnomalies(ts.series.signups, { metric: "verified_signups" }),
      ...detectAnomalies(ts.series.cpaCents, { metric: "cpa_cents" }),
      ...detectAnomalies(ts.series.stops, { metric: "stop_rate" }),
    ];
    return {
      alerts,
      safety: { ...this.safetyCounters },
    };
  }

  async getSupplyDemandCells(
    bridge?: NetworkCoreBridge,
    cityFilter?: string,
  ): Promise<SupplyDemandCell[]> {
    const normalizedFilter = cityFilter?.trim().toLowerCase() || undefined;
    const cellsByKey = new Map<
      string,
      { city: string; lane: string; supply: number; demand: number; includesMinor: boolean }
    >();

    if (bridge) {
      const [k5Snapshot, deficits] = await Promise.all([
        bridge.getSupplyDemandK5(normalizedFilter).catch(() => null),
        typeof bridge.getSupplyDeficits === "function"
          ? bridge.getSupplyDeficits(normalizedFilter).catch(() => [])
          : Promise.resolve([]),
      ]);
      for (const row of k5Snapshot?.signals ?? []) {
        const city = row.city.trim().toLowerCase();
        const lane = row.appId.trim().toLowerCase();
        const key = `${city}:${lane}`;
        const prev = cellsByKey.get(key) ?? {
          city,
          lane,
          supply: 0,
          demand: 0,
          includesMinor: false,
        };
        prev.supply += Math.max(0, row.activeAdultBucket);
        prev.demand += Math.max(0, row.activeAdultBucket + row.openReviewCount + row.outboundWaitingCount);
        cellsByKey.set(key, prev);
      }
      for (const def of deficits ?? []) {
        const city = def.city.trim().toLowerCase();
        const lane = def.desireLane.trim().toLowerCase();
        if (!city || !lane) continue;
        const key = `${city}:${lane}`;
        const prev = cellsByKey.get(key) ?? {
          city,
          lane,
          supply: 0,
          demand: 0,
          includesMinor: false,
        };
        prev.supply = Math.max(prev.supply, Math.max(0, def.activeAdultBucket));
        prev.demand = Math.max(
          prev.demand,
          Math.max(0, def.activeAdultBucket + def.unmetAdultBucket),
        );
        cellsByKey.set(key, prev);
      }
    }

    const [campaigns, humans, vips] = await Promise.all([
      this.store.listCampaigns({ city: normalizedFilter, limit: 200 }),
      this.store.listHumans({ city: normalizedFilter, limit: 500 }),
      this.store.listVipProspects({ city: normalizedFilter, limit: 500 }),
    ]);

    for (const c of campaigns) {
      const city = c.city.trim().toLowerCase();
      const lane = (c.desireLane ?? c.appId).trim().toLowerCase();
      const key = `${city}:${lane}`;
      if (!cellsByKey.has(key)) {
        cellsByKey.set(key, { city, lane, supply: 0, demand: 0, includesMinor: false });
      }
    }
    for (const h of humans) {
      if (h.stopped || h.banned) continue;
      const city = h.city.trim().toLowerCase();
      const lane = h.role === "creator" || h.role === "street_worker" ? "creators_field" : "ntwrk";
      const key = `${city}:${lane}`;
      const cell = cellsByKey.get(key) ?? {
        city,
        lane,
        supply: 0,
        demand: 0,
        includesMinor: false,
      };
      if (h.lowestAge !== null && h.lowestAge < 18) {
        cell.includesMinor = true;
      } else {
        cell.supply += 1;
      }
      cellsByKey.set(key, cell);
    }
    for (const v of vips) {
      if (v.status === "declined") continue;
      const city = v.city.trim().toLowerCase();
      const lane = (v.desireLane ?? "vip").trim().toLowerCase();
      const key = `${city}:${lane}`;
      const cell = cellsByKey.get(key) ?? {
        city,
        lane,
        supply: 0,
        demand: 0,
        includesMinor: false,
      };
      cell.demand += 1;
      cellsByKey.set(key, cell);
    }

    const out: SupplyDemandCell[] = [...cellsByKey.values()]
      .sort((a, b) => a.city.localeCompare(b.city) || a.lane.localeCompare(b.lane))
      .map((cell) => {
        const suppressed =
          !supplyDemandCellReportable(cell.supply, cell.includesMinor) ||
          !supplyDemandCellReportable(cell.demand, cell.includesMinor);
        return {
          city: cell.city,
          lane: cell.lane,
          supply: suppressed ? null : cell.supply,
          demand: suppressed ? null : cell.demand,
          suppressed,
        };
      });

    if (typeof this.store.upsertAnalyticsRollup === "function") {
      const bucketDay = new Date(this.clock.now()).toISOString().slice(0, 10);
      await this.store
        .upsertAnalyticsRollup({
          rollupKey: `supply_demand:${normalizedFilter ?? "all"}:${bucketDay}`,
          rollupKind: "supply_demand",
          city: normalizedFilter ?? null,
          bucketDay,
          metrics: { cells: out },
        })
        .catch(() => undefined);
    }
    return out;
  }

  async getOverviewSnapshot(
    bridge?: NetworkCoreBridge,
    filter: AnalyticsFilter = {},
  ): Promise<{
    funnel: FunnelResult;
    safety: SafetyInvariantCounters;
    safetyViolations: number;
    supplyDemandCells: SupplyDemandCell[];
    rollups: AnalyticsRollupRecord[];
  }> {
    const [funnel, safety, safetyViolations, supplyDemandCells, rollups] = await Promise.all([
      this.getFunnel(filter),
      this.getSafetyCounters(),
      this.getSafetyViolationCount(),
      this.getSupplyDemandCells(bridge, filter.city),
      typeof this.store.listAnalyticsRollups === "function"
        ? this.store.listAnalyticsRollups({ city: filter.city, limit: 50 }).catch(() => [])
        : Promise.resolve([]),
    ]);
    return { funnel, safety, safetyViolations, supplyDemandCells, rollups };
  }

  async querySlice(query: SliceQuery): Promise<SliceResult> {
    const { engine } = await this.buildEngine();
    return engine.slice(query);
  }

  exportSliceCsv(result: SliceResult): string {
    return exportScrubbedCsv(result);
  }

  async listTrajectories(filter: TrajectoryQuery = {}): Promise<{
    traces: TrajectoryManifestRow[];
    hotTail: TrajectorySpan[];
    driver: TrajectoryStorageDriver;
  }> {
    await this.trajectoryWriter.flush().catch(() => undefined);
    const [rawTraces, persisted] = await Promise.all([
      this.manifestStore.query(filter),
      typeof this.store.listTrajectoryManifests === "function"
        ? this.store
            .listTrajectoryManifests({
              appId: filter.appId,
              kind: filter.kind,
              status: filter.status,
              flag: filter.flag,
              limit: filter.limit ?? 50,
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    if (typeof this.store.upsertTrajectoryManifest === "function") {
      const persistedById = new Map(persisted.map((p) => [p.traceId, p]));
      const toPersist = rawTraces.filter((row) => {
        const existing = persistedById.get(row.traceId);
        return !existing || existing.spanCount !== row.spanCount || existing.status !== row.status;
      });
      await Promise.all(
        toPersist.map((row) =>
          this.store
            .upsertTrajectoryManifest({
              traceId: row.traceId,
              appId: row.appId,
              kind: row.kind,
              entityId: row.entityId,
              status: row.status,
              startedAt: row.startedAt,
              endedAt: row.startedAt + Math.max(0, row.durationMs),
              spanCount: row.spanCount,
              flags: row.flags,
              manifest: row as unknown as Record<string, unknown>,
            })
            .catch(() => undefined),
        ),
      );
    }

    const hydrateManifest = (p: {
      traceId: string;
      appId: string;
      kind: string;
      entityId: string | null;
      status: string;
      startedAt: number;
      endedAt: number | null;
      spanCount: number;
      flags: string[];
      manifest: Record<string, unknown>;
    }): TrajectoryManifestRow => {
      const raw = p.manifest as Partial<TrajectoryManifestRow>;
      return {
        traceId: p.traceId,
        appId: (raw.appId ?? p.appId) as TrajectoryManifestRow["appId"],
        city: raw.city ?? null,
        kind: (raw.kind ?? p.kind) as TrajectoryManifestRow["kind"],
        entityType: raw.entityType ?? null,
        entityId: raw.entityId ?? p.entityId,
        personId: raw.personId ?? null,
        status: (raw.status ?? p.status) as TrajectoryManifestRow["status"],
        model: raw.model ?? null,
        spanCount: p.spanCount,
        inputTokens: raw.inputTokens ?? 0,
        outputTokens: raw.outputTokens ?? 0,
        costMicros: raw.costMicros ?? 0,
        durationMs: raw.durationMs ?? (p.endedAt != null ? Math.max(0, p.endedAt - p.startedAt) : 0),
        flags: p.flags,
        storageDriver: raw.storageDriver ?? this.driver,
        objectKey: raw.objectKey ?? "",
        byteOffset: raw.byteOffset ?? 0,
        byteLength: raw.byteLength ?? 0,
        startedAt: p.startedAt,
      };
    };

    const byTrace = new Map<string, TrajectoryManifestRow>();
    for (const row of rawTraces) byTrace.set(row.traceId, row);
    for (const p of persisted) {
      if (!byTrace.has(p.traceId)) {
        byTrace.set(p.traceId, hydrateManifest(p));
      }
    }

    const traces = [...byTrace.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, filter.limit ?? 50);
    const hotTail = this.trajectoryWriter.tailHot({
      app: filter.appId,
      traceId: filter.traceId,
      entityId: filter.entityId,
      kind: filter.kind,
      status: filter.status,
      limit: filter.limit ?? 50,
    });
    return { traces, hotTail, driver: this.driver };
  }

  async readTrace(traceId: string, decrypt: boolean): Promise<{
    traceId: string;
    manifest: TrajectoryManifestRow | null;
    spans: DecryptedTrajectorySpan[];
  }> {
    await this.trajectoryWriter.flush().catch(() => undefined);
    let manifest = (await this.manifestStore.getByTraceId("marketing", traceId)) ?? null;
    if (!manifest && typeof this.store.getTrajectoryManifest === "function") {
      const persisted = await this.store.getTrajectoryManifest(traceId).catch(() => null);
      if (persisted) {
        const raw = persisted.manifest as Partial<TrajectoryManifestRow>;
        manifest = {
          traceId: persisted.traceId,
          appId: (raw.appId ?? persisted.appId) as TrajectoryManifestRow["appId"],
          city: raw.city ?? null,
          kind: (raw.kind ?? persisted.kind) as TrajectoryManifestRow["kind"],
          entityType: raw.entityType ?? null,
          entityId: raw.entityId ?? persisted.entityId,
          personId: raw.personId ?? null,
          status: (raw.status ?? persisted.status) as TrajectoryManifestRow["status"],
          model: raw.model ?? null,
          spanCount: persisted.spanCount,
          inputTokens: raw.inputTokens ?? 0,
          outputTokens: raw.outputTokens ?? 0,
          costMicros: raw.costMicros ?? 0,
          durationMs:
            raw.durationMs ??
            (persisted.endedAt != null ? Math.max(0, persisted.endedAt - persisted.startedAt) : 0),
          flags: persisted.flags,
          storageDriver: raw.storageDriver ?? this.driver,
          objectKey: raw.objectKey ?? "",
          byteOffset: raw.byteOffset ?? 0,
          byteLength: raw.byteLength ?? 0,
          startedAt: persisted.startedAt,
        };
      }
    }
    const spans = await this.trajectoryWriter.readTrace("marketing", traceId, { decrypt });
    return { traceId, manifest, spans };
  }

  async shutdown(): Promise<void> {
    await this.trajectoryWriter.shutdown().catch(() => undefined);
  }
}
