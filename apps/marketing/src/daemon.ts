import { RealClock } from "../../../packages/core/src/clock.ts";
import { maxUnansweredCold, stopRateExceedsCeiling } from "../../../packages/core/src/generated/marketingPolicy.ts";
import { computeBanditAllocations, toAllocatorBanditArm } from "./bandit.ts";
import { banditMaxStopRateBps, DEFAULT_OUTBOUND_BACKLOG_LIMIT, DEFAULT_REVIEW_BACKLOG_LIMIT } from "./constants.ts";
import {
  computeDemandSteeringWeights,
  type NetworkCoreBridge,
  type SupplyDeficitSignal,
} from "./network-bridge.ts";
import { evaluateQueuePressure, isDeviceLeaseHeldByOther, keyedContactHash } from "./policy.ts";
import type {
  BanditArm,
  BdDeal,
  BrandAppId,
  Campaign,
  CityAppDemandSignal,
  Clock,
  DeviceNode,
  HumanPartner,
  MarketingTask,
  OutreachMessage,
  RiskDial,
  VipProspect,
} from "./types.ts";

export interface CampaignStopStats {
  contactedHumans: number;
  stoppedHumans: number;
  stopRateBps: number;
}

export interface BanditArmBatchUpdate {
  id: string;
  alpha: number;
  beta: number;
  weight: number;
  status: BanditArm["status"];
}

export interface AutopilotStore {
  listCampaigns(filter?: { status?: Campaign["status"]; limit?: number; offset?: number }): Promise<Campaign[]>;
  setRiskDial(id: string, riskDial: RiskDial, billingArmed?: boolean): Promise<Campaign>;
  listDevices(filter?: { limit?: number; offset?: number }): Promise<DeviceNode[]>;
  releaseDeviceLease(id: string, leaseHolder?: string): Promise<DeviceNode>;
  sweepExpiredDeviceLeases?(): Promise<number>;
  listOutreachMessages(filter?: { campaignId?: string; limit?: number; offset?: number }): Promise<OutreachMessage[]>;
  listHumans(filter?: { city?: string; limit?: number; offset?: number }): Promise<HumanPartner[]>;
  resetDailyCounters(): Promise<void>;
  getCampaignStopStats?(campaignId: string): Promise<CampaignStopStats>;
  listBanditArms?(campaignId: string): Promise<BanditArm[]>;
  upsertBanditArm?(arm: Omit<BanditArm, "id" | "updatedAt"> & { id?: string }): Promise<BanditArm>;
  updateBanditArmsBatch?(updates: readonly BanditArmBatchUpdate[]): Promise<BanditArm[]>;
  getRuntimeState?<T = Record<string, unknown>>(stateKey: string): Promise<T | null>;
  setRuntimeState?(stateKey: string, state: unknown): Promise<void>;
  listTasks?(filter?: { campaignId?: string; limit?: number; offset?: number }): Promise<MarketingTask[]>;
  listBdDeals?(filter?: { campaignId?: string; stage?: BdDeal["stage"]; limit?: number; offset?: number }): Promise<BdDeal[]>;
  listVipProspects?(filter?: { campaignId?: string; status?: VipProspect["status"]; limit?: number; offset?: number }): Promise<VipProspect[]>;
  isContactSuppressed?(contactHash: string): Promise<{ reason: string; isMinor: boolean } | null>;
  getContactTouchpointStats?(
    contactHash: string,
    nowMs: number,
  ): Promise<{
    daysSinceLastCold: number;
    coldTouches30d: number;
    unansweredColdStreak: number;
    opTouchesToday: number;
  }>;
}

export interface DaemonFollowUpItem {
  readonly kind: "bd" | "vip";
  readonly campaignId: string;
  readonly entityId: string;
  readonly label: string;
  readonly daysSinceLastTouch: number;
}

export type DaemonEventType =
  | "daemon_started"
  | "daemon_stopped"
  | "tick_completed"
  | "daily_reset"
  | "risk_dial_lockdown"
  | "device_lease_swept"
  | "bandit_rebalanced"
  | "queue_pressure_paused"
  | "queue_pressure_resumed"
  | "follow_up_due"
  | "gmail_inbox_polled"
  | "venue_closures_synced"
  | "supply_deficits_synced"
  | "fiat_payouts_reconciled"
  | "discovery_run"
  | "bd_audits_dispatched"
  | "tick_error";

export interface DaemonEvent {
  readonly type: DaemonEventType;
  readonly timestamp: string;
  readonly payload: Record<string, unknown>;
}

export interface DaemonCampaignTickSummary {
  readonly campaignId: string;
  readonly slug: string;
  readonly stopRateBps: number;
  readonly stopSpikeTriggeredLockdown: boolean;
  readonly queuePressurePaused: boolean;
  readonly queuePressureReason: string | null;
  readonly banditArmsRebalanced: number;
  readonly customTickExecuted: boolean;
}

export interface DaemonTickReport {
  readonly tickNumber: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly utcDay: string;
  readonly dailyResetExecuted: boolean;
  readonly expiredLeasesSwept: number;
  readonly queuePressurePausedCount: number;
  readonly campaignsProcessed: readonly DaemonCampaignTickSummary[];
  readonly followUpsDue?: readonly DaemonFollowUpItem[];
  readonly errors: readonly string[];
}

export interface DaemonStatusSnapshot {
  readonly running: boolean;
  readonly inFlight: boolean;
  readonly intervalMs: number;
  readonly tickCount: number;
  readonly lastResetUtcDay: string | null;
  readonly startedAt: string | null;
  readonly lastTickAt: string | null;
  readonly pausedQueues: Readonly<Record<string, string>>;
  readonly lastTickReport: DaemonTickReport | null;
}

export interface MarketingAutopilotDaemonOptions {
  readonly store: AutopilotStore;
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly bridge?: Pick<NetworkCoreBridge, "getDemandAndPressure"> & Partial<Pick<NetworkCoreBridge, "getSupplyDeficits">>;
  readonly intervalMs?: number;
  readonly minStopSamples?: number;
  readonly maxStopRateBps?: number;
  readonly reviewBacklogLimit?: number;
  readonly outboundBacklogLimit?: number;
  readonly hysteresisResumeRatio?: number;
  readonly followUpDays?: number;
  readonly gmailPollIntervalMs?: number;
  readonly venueClosureSyncIntervalMs?: number;
  readonly banditRebalanceIntervalMs?: number;
  readonly banditMinObservationDelta?: number;
  readonly fiatPayoutReconcileIntervalMs?: number;
  readonly discoveryIntervalMs?: number;
  readonly bdAuditIntervalMs?: number;
  readonly runCampaignTick?: (campaign: Campaign) => Promise<void>;
  readonly onFollowUpDue?: (item: DaemonFollowUpItem) => Promise<void>;
  readonly pollGmailInbox?: () => Promise<unknown>;
  readonly syncVenueClosures?: () => Promise<unknown>;
  readonly reconcileFiatPayouts?: () => Promise<unknown>;
  readonly runScheduledDiscovery?: () => Promise<unknown>;
  readonly dispatchDueBdAudits?: () => Promise<unknown>;
  readonly onEvent?: (event: DaemonEvent) => void;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_MIN_STOP_SAMPLES = 20;
const DEFAULT_HYSTERESIS_RESUME_RATIO = 0.8;
const DEFAULT_FOLLOW_UP_DAYS = 14;
const DEFAULT_GMAIL_POLL_INTERVAL_MS = 5 * 60_000;
const DEFAULT_BANDIT_REBALANCE_INTERVAL_MS = 6 * 60 * 60_000;
const DEFAULT_BANDIT_MIN_OBS_DELTA = 5;
const DEFAULT_FIAT_RECONCILE_INTERVAL_MS = 10 * 60_000;
const DEFAULT_DISCOVERY_INTERVAL_MS = 6 * 60 * 60_000;
const DEFAULT_BD_AUDIT_INTERVAL_MS = 60 * 60_000;
const STATE_KEY_PAUSED_QUEUES = "daemon:paused_queues";
const STATE_KEY_LAST_RESET_DAY = "daemon:last_reset_utc_day";
const STATE_KEY_EMITTED_FOLLOWUPS = "daemon:emitted_followups";
const STATE_KEY_BANDIT_CADENCE = "daemon:bandit_cadence";
const ALL_BRAND_APPS: readonly BrandAppId[] = ["slop", "peon", "friends", "ntwrk"];

function utcDayFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function queueKey(city: string, appId: BrandAppId): string {
  return `${city.trim().toLowerCase()}:${appId}`;
}

export class MarketingAutopilotDaemon {
  private readonly store: AutopilotStore;
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;
  private readonly bridge?: Pick<NetworkCoreBridge, "getDemandAndPressure"> & Partial<Pick<NetworkCoreBridge, "getSupplyDeficits">>;
  private readonly intervalMs: number;
  private readonly minStopSamples: number;
  private readonly maxStopRateBps: number;
  private readonly reviewBacklogLimit: number;
  private readonly outboundBacklogLimit: number;
  private readonly hysteresisResumeRatio: number;
  private readonly followUpDays: number;
  private readonly gmailPollIntervalMs: number;
  private readonly venueClosureSyncIntervalMs: number;
  private readonly banditRebalanceIntervalMs: number;
  private readonly banditMinObservationDelta: number;
  private readonly fiatPayoutReconcileIntervalMs: number;
  private readonly discoveryIntervalMs: number;
  private readonly bdAuditIntervalMs: number;
  private readonly runCampaignTick?: (campaign: Campaign) => Promise<void>;
  private readonly onFollowUpDue?: (item: DaemonFollowUpItem) => Promise<void>;
  private readonly pollGmailInbox?: () => Promise<unknown>;
  private readonly syncVenueClosures?: () => Promise<unknown>;
  private readonly reconcileFiatPayouts?: () => Promise<unknown>;
  private readonly runScheduledDiscovery?: () => Promise<unknown>;
  private readonly dispatchDueBdAudits?: () => Promise<unknown>;
  private readonly onEvent?: (event: DaemonEvent) => void;

  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightTick: Promise<DaemonTickReport> | null = null;
  private queuePressureRefresh: Promise<void> | null = null;
  private tickCount = 0;
  private lastResetUtcDay: string | null = null;
  private lastGmailPollMs: number | null = null;
  private lastVenueClosureSyncMs: number | null = null;
  private lastFiatReconcileMs: number | null = null;
  private lastDiscoveryRunMs: number | null = null;
  private lastBdAuditRunMs: number | null = null;
  private runtimeStateHydrated = false;
  private startedAt: string | null = null;
  private lastTickAt: string | null = null;
  private lastTickReport: DaemonTickReport | null = null;
  private readonly pausedQueues = new Map<string, string>();
  private readonly emittedFollowUps = new Map<string, string>();
  private readonly banditRebalanceState = new Map<string, { lastMs: number; obsTotal: number }>();
  private latestSupplyDeficits: SupplyDeficitSignal[] = [];
  private latestDemandMultipliers: Readonly<Record<string, number>> = {};

  constructor(opts: MarketingAutopilotDaemonOptions) {
    this.store = opts.store;
    this.clock = opts.clock ?? new RealClock();
    this.env = opts.env ?? process.env;
    this.bridge = opts.bridge;
    this.intervalMs = Math.max(250, Math.floor(opts.intervalMs ?? DEFAULT_INTERVAL_MS));
    this.minStopSamples = Math.max(1, Math.floor(opts.minStopSamples ?? DEFAULT_MIN_STOP_SAMPLES));
    this.maxStopRateBps = Math.max(1, Math.floor(opts.maxStopRateBps ?? banditMaxStopRateBps));
    this.reviewBacklogLimit = Math.max(
      1,
      Math.floor(opts.reviewBacklogLimit ?? DEFAULT_REVIEW_BACKLOG_LIMIT),
    );
    this.outboundBacklogLimit = Math.max(
      1,
      Math.floor(opts.outboundBacklogLimit ?? DEFAULT_OUTBOUND_BACKLOG_LIMIT),
    );
    const ratio = opts.hysteresisResumeRatio ?? DEFAULT_HYSTERESIS_RESUME_RATIO;
    this.hysteresisResumeRatio = Number.isFinite(ratio)
      ? Math.max(0.1, Math.min(0.99, ratio))
      : DEFAULT_HYSTERESIS_RESUME_RATIO;
    this.followUpDays = Math.max(1, Math.floor(opts.followUpDays ?? DEFAULT_FOLLOW_UP_DAYS));
    this.gmailPollIntervalMs = Math.max(
      1_000,
      Math.floor(opts.gmailPollIntervalMs ?? DEFAULT_GMAIL_POLL_INTERVAL_MS),
    );
    this.venueClosureSyncIntervalMs = Math.max(
      1_000,
      Math.floor(opts.venueClosureSyncIntervalMs ?? 15 * 60_000),
    );
    this.banditRebalanceIntervalMs = Math.max(
      0,
      Math.floor(opts.banditRebalanceIntervalMs ?? DEFAULT_BANDIT_REBALANCE_INTERVAL_MS),
    );
    this.banditMinObservationDelta = Math.max(
      1,
      Math.floor(opts.banditMinObservationDelta ?? DEFAULT_BANDIT_MIN_OBS_DELTA),
    );
    this.fiatPayoutReconcileIntervalMs = Math.max(
      1_000,
      Math.floor(opts.fiatPayoutReconcileIntervalMs ?? DEFAULT_FIAT_RECONCILE_INTERVAL_MS),
    );
    this.discoveryIntervalMs = Math.max(
      1_000,
      Math.floor(opts.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS),
    );
    this.bdAuditIntervalMs = Math.max(
      1_000,
      Math.floor(opts.bdAuditIntervalMs ?? DEFAULT_BD_AUDIT_INTERVAL_MS),
    );
    this.runCampaignTick = opts.runCampaignTick;
    this.onFollowUpDue = opts.onFollowUpDue;
    this.pollGmailInbox = opts.pollGmailInbox;
    this.syncVenueClosures = opts.syncVenueClosures;
    this.reconcileFiatPayouts = opts.reconcileFiatPayouts;
    this.runScheduledDiscovery = opts.runScheduledDiscovery;
    this.dispatchDueBdAudits = opts.dispatchDueBdAudits;
    this.onEvent = opts.onEvent;
  }

  private emit(type: DaemonEventType, payload: Record<string, unknown>): void {
    if (!this.onEvent) return;
    this.onEvent({
      type,
      timestamp: new Date(this.clock.now()).toISOString(),
      payload,
    });
  }

  getStatus(): DaemonStatusSnapshot {
    return {
      running: this.running,
      inFlight: this.inFlightTick !== null,
      intervalMs: this.intervalMs,
      tickCount: this.tickCount,
      lastResetUtcDay: this.lastResetUtcDay,
      startedAt: this.startedAt,
      lastTickAt: this.lastTickAt,
      pausedQueues: Object.fromEntries(this.pausedQueues.entries()),
      lastTickReport: this.lastTickReport,
    };
  }

  isQueuePaused(city: string, appId: Campaign["appId"]): { paused: boolean; reason: string | null } {
    const normalizedCity = city.trim().toLowerCase();
    if (appId === "all") {
      for (const brand of ALL_BRAND_APPS) {
        const reason = this.pausedQueues.get(queueKey(normalizedCity, brand));
        if (reason) return { paused: true, reason };
      }
      return { paused: false, reason: null };
    }
    const reason = this.pausedQueues.get(queueKey(normalizedCity, appId));
    return reason ? { paused: true, reason } : { paused: false, reason: null };
  }

  getSupplyDeficits(): readonly SupplyDeficitSignal[] {
    return this.latestSupplyDeficits;
  }

  getDemandMultipliers(): Readonly<Record<string, number>> {
    return this.latestDemandMultipliers;
  }

  async refreshSupplyDeficits(): Promise<readonly SupplyDeficitSignal[]> {
    if (!this.bridge?.getSupplyDeficits) return this.latestSupplyDeficits;
    const deficits = await this.bridge.getSupplyDeficits();
    this.latestSupplyDeficits = [...deficits];
    this.latestDemandMultipliers = computeDemandSteeringWeights(deficits);
    if (deficits.length > 0) {
      this.emit("supply_deficits_synced", {
        count: deficits.length,
        keys: Object.keys(this.latestDemandMultipliers),
      });
    }
    return this.latestSupplyDeficits;
  }

  async refreshQueueBackpressure(): Promise<void> {
    if (this.queuePressureRefresh) return this.queuePressureRefresh;
    if (!this.bridge) return;
    const refresh = (async () => {
      await this.hydrateRuntimeState([]);
      const signals = await this.bridge!.getDemandAndPressure();
      const changed = this.updateQueueBackpressure(signals);
      if (changed) {
        await this.persistRuntimeState(
          STATE_KEY_PAUSED_QUEUES,
          Object.fromEntries(this.pausedQueues.entries()),
          [],
          true,
        );
      }
    })();
    this.queuePressureRefresh = refresh;
    try {
      await refresh;
    } finally {
      this.queuePressureRefresh = null;
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const nowMs = this.clock.now();
    this.startedAt = new Date(nowMs).toISOString();
    this.emit("daemon_started", { intervalMs: this.intervalMs });
    this.scheduleNext();
  }

  async stop(drainTimeoutMs = 5_000): Promise<void> {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick !== null) {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        this.inFlightTick.catch(() => undefined),
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(resolve, Math.max(50, drainTimeoutMs));
          timeoutHandle.unref?.();
        }),
      ]);
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }
    this.emit("daemon_stopped", { tickCount: this.tickCount });
  }

  private scheduleNext(): void {
    if (!this.running) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tickNow().finally(() => {
        if (this.running) {
          this.scheduleNext();
        }
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async tickNow(): Promise<DaemonTickReport> {
    if (this.inFlightTick !== null) {
      return this.inFlightTick;
    }
    const task = this.executeTick();
    this.inFlightTick = task;
    try {
      return await task;
    } finally {
      if (this.inFlightTick === task) {
        this.inFlightTick = null;
      }
    }
  }

  private async hydrateRuntimeState(errors: string[]): Promise<void> {
    if (this.runtimeStateHydrated) return;
    if (typeof this.store.getRuntimeState !== "function") {
      this.runtimeStateHydrated = true;
      return;
    }
    try {
      const persistedReset = await this.store.getRuntimeState<{ utcDay?: string }>(
        STATE_KEY_LAST_RESET_DAY,
      );
      if (persistedReset && typeof persistedReset.utcDay === "string" && persistedReset.utcDay) {
        this.lastResetUtcDay = persistedReset.utcDay;
      }
      const persistedQueues = await this.store.getRuntimeState<Record<string, unknown>>(
        STATE_KEY_PAUSED_QUEUES,
      );
      if (persistedQueues && typeof persistedQueues === "object") {
        for (const [k, v] of Object.entries(persistedQueues)) {
          if (typeof v === "string" && v.trim()) {
            this.pausedQueues.set(k, v);
          }
        }
      }
      const persistedFollowUps = await this.store.getRuntimeState<Record<string, unknown>>(
        STATE_KEY_EMITTED_FOLLOWUPS,
      );
      if (persistedFollowUps && typeof persistedFollowUps === "object") {
        for (const [k, v] of Object.entries(persistedFollowUps)) {
          if (typeof v === "string" && v.trim()) {
            this.recordFollowUpEmitted(k, v);
          }
        }
      }
      const persistedBandit = await this.store.getRuntimeState<Record<string, unknown>>(
        STATE_KEY_BANDIT_CADENCE,
      );
      if (persistedBandit && typeof persistedBandit === "object") {
        for (const [k, v] of Object.entries(persistedBandit)) {
          if (v && typeof v === "object") {
            const rec = v as { lastMs?: unknown; obsTotal?: unknown };
            if (typeof rec.lastMs === "number" && Number.isFinite(rec.lastMs)) {
              this.banditRebalanceState.set(k, {
                lastMs: rec.lastMs,
                obsTotal: typeof rec.obsTotal === "number" && Number.isFinite(rec.obsTotal) ? rec.obsTotal : 0,
              });
            }
          }
        }
      }
      this.runtimeStateHydrated = true;
    } catch (err) {
      errors.push(`hydrate_state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async paginateAll<T>(
    fetchPage: (limit: number, offset: number) => Promise<T[]>,
    pageSize = 200,
    maxRows = 5_000,
  ): Promise<T[]> {
    const all: T[] = [];
    for (let offset = 0; offset < maxRows; offset += pageSize) {
      const page = await fetchPage(pageSize, offset);
      all.push(...page);
      if (page.length < pageSize) break;
    }
    return all;
  }

  private async persistRuntimeState(
    key: string,
    value: unknown,
    errors: string[],
    requiresHydration = false,
  ): Promise<void> {
    // The map states are persisted as whole-map snapshots. When hydration
    // failed, the in-memory map is only the entries seen since boot, so
    // writing it would erase persisted entries this process never read
    // (paused queues, emitted follow-ups, bandit cadence). Keep the change
    // in memory; a later tick hydrates and the next write carries both.
    if (requiresHydration && !this.runtimeStateHydrated) return;
    if (typeof this.store.setRuntimeState !== "function") return;
    try {
      await this.store.setRuntimeState(key, value);
    } catch (err) {
      errors.push(`persist_state(${key}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private updateQueueBackpressure(signals: readonly CityAppDemandSignal[]): boolean {
    const reviewResumeCeiling = Math.floor(this.reviewBacklogLimit * this.hysteresisResumeRatio);
    const outboundResumeCeiling = Math.floor(
      this.outboundBacklogLimit * this.hysteresisResumeRatio,
    );
    let changed = false;

    for (const signal of signals) {
      const key = queueKey(signal.city, signal.appId);
      const wasPaused = this.pausedQueues.has(key);
      const prevReason = this.pausedQueues.get(key);
      const decision = evaluateQueuePressure({
        lineRestricted: signal.lineRestricted,
        reviewOverdue: signal.overdueReviewCount,
        reviewOpen: signal.openReviewCount,
        reviewBacklogLimit: this.reviewBacklogLimit,
        outboundWaiting: signal.outboundWaitingCount,
        outboundBacklogLimit: this.outboundBacklogLimit,
      });

      if (signal.queuePressurePaused || decision.paused) {
        const reason = decision.reason ?? "queue_pressure_paused";
        this.pausedQueues.set(key, reason);
        if (!wasPaused || prevReason !== reason) changed = true;
        if (!wasPaused) {
          this.emit("queue_pressure_paused", {
            city: signal.city,
            appId: signal.appId,
            reason,
            openReviewCount: signal.openReviewCount,
            overdueReviewCount: signal.overdueReviewCount,
            outboundWaitingCount: signal.outboundWaitingCount,
            lineRestricted: signal.lineRestricted,
          });
        }
      } else if (wasPaused) {
        const belowHysteresis =
          !signal.lineRestricted &&
          signal.overdueReviewCount === 0 &&
          signal.openReviewCount < reviewResumeCeiling &&
          signal.outboundWaitingCount < outboundResumeCeiling;
        if (belowHysteresis) {
          this.pausedQueues.delete(key);
          changed = true;
          this.emit("queue_pressure_resumed", {
            city: signal.city,
            appId: signal.appId,
            openReviewCount: signal.openReviewCount,
            outboundWaitingCount: signal.outboundWaitingCount,
            reviewResumeCeiling,
            outboundResumeCeiling,
          });
        }
      }
    }
    return changed;
  }

  private async executeTick(): Promise<DaemonTickReport> {
    const startMs = this.clock.now();
    const startedAt = new Date(startMs).toISOString();
    const utcDay = utcDayFromMs(startMs);
    const errors: string[] = [];
    let dailyResetExecuted = false;
    let expiredLeasesSwept = 0;
    const followUpsDue: DaemonFollowUpItem[] = [];

    await this.hydrateRuntimeState(errors);

    if (this.lastResetUtcDay !== null && this.lastResetUtcDay !== utcDay) {
      try {
        await this.store.resetDailyCounters();
        dailyResetExecuted = true;
        this.lastResetUtcDay = utcDay;
        await this.persistRuntimeState(STATE_KEY_LAST_RESET_DAY, { utcDay }, errors);
        this.emit("daily_reset", { utcDay });
      } catch (err) {
        errors.push(`daily_reset: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (this.lastResetUtcDay === null) {
      this.lastResetUtcDay = utcDay;
      await this.persistRuntimeState(STATE_KEY_LAST_RESET_DAY, { utcDay }, errors);
    }

    try {
      await this.refreshQueueBackpressure();
    } catch (err) {
      errors.push(`queue_pressure: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await this.refreshSupplyDeficits();
    } catch (err) {
      errors.push(`supply_deficits: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (
      this.pollGmailInbox &&
      (this.lastGmailPollMs === null || startMs - this.lastGmailPollMs >= this.gmailPollIntervalMs)
    ) {
      try {
        const result = await this.pollGmailInbox();
        this.lastGmailPollMs = startMs;
        this.emit("gmail_inbox_polled", { result: result ?? null });
      } catch (err) {
        errors.push(`gmail_inbox_poll: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (
      this.syncVenueClosures &&
      (this.lastVenueClosureSyncMs === null ||
        startMs - this.lastVenueClosureSyncMs >= this.venueClosureSyncIntervalMs)
    ) {
      try {
        const result = await this.syncVenueClosures();
        this.lastVenueClosureSyncMs = startMs;
        this.emit("venue_closures_synced", { result: result ?? null });
      } catch (err) {
        errors.push(`venue_closures_sync: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (
      this.reconcileFiatPayouts &&
      (this.lastFiatReconcileMs === null ||
        startMs - this.lastFiatReconcileMs >= this.fiatPayoutReconcileIntervalMs)
    ) {
      try {
        const result = await this.reconcileFiatPayouts();
        this.lastFiatReconcileMs = startMs;
        this.emit("fiat_payouts_reconciled", { result: result ?? null });
      } catch (err) {
        errors.push(`fiat_payouts_reconcile: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (
      this.runScheduledDiscovery &&
      (this.lastDiscoveryRunMs === null ||
        startMs - this.lastDiscoveryRunMs >= this.discoveryIntervalMs)
    ) {
      try {
        const result = await this.runScheduledDiscovery();
        this.lastDiscoveryRunMs = startMs;
        this.emit("discovery_run", { result: result ?? null });
      } catch (err) {
        errors.push(`scheduled_discovery: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (
      this.dispatchDueBdAudits &&
      (this.lastBdAuditRunMs === null ||
        startMs - this.lastBdAuditRunMs >= this.bdAuditIntervalMs)
    ) {
      try {
        const result = await this.dispatchDueBdAudits();
        this.lastBdAuditRunMs = startMs;
        this.emit("bd_audits_dispatched", { result: result ?? null });
      } catch (err) {
        errors.push(`bd_audits_dispatch: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    try {
      if (typeof this.store.sweepExpiredDeviceLeases === "function") {
        const swept = await this.store.sweepExpiredDeviceLeases();
        expiredLeasesSwept += Math.max(0, swept);
        if (swept > 0) {
          this.emit("device_lease_swept", { count: swept });
        }
      } else {
        const devices = await this.paginateAll((limit, offset) =>
          this.store.listDevices({ limit, offset }),
        );
        const nowMs = this.clock.now();
        for (const dev of devices) {
          if (dev.leaseHolder !== null && dev.leaseExpiresAt !== null) {
            const activeForeign = isDeviceLeaseHeldByOther(dev, "__daemon_sweep__", nowMs);
            if (!activeForeign) {
              try {
                await this.store.releaseDeviceLease(dev.id, dev.leaseHolder);
                expiredLeasesSwept += 1;
                this.emit("device_lease_swept", {
                  deviceId: dev.id,
                  previousHolder: dev.leaseHolder,
                });
              } catch (leaseErr) {
                errors.push(
                  `device_lease_sweep(${dev.id}): ${leaseErr instanceof Error ? leaseErr.message : String(leaseErr)}`,
                );
              }
            }
          }
        }
      }
    } catch (err) {
      errors.push(`device_lease_sweep: ${err instanceof Error ? err.message : String(err)}`);
    }

    const campaignsProcessed: DaemonCampaignTickSummary[] = [];
    try {
      const activeCampaigns = await this.paginateAll((limit, offset) =>
        this.store.listCampaigns({ status: "active", limit, offset }),
      );
      for (const campaign of activeCampaigns) {
        const summary = await this.processCampaign(
          campaign,
          utcDay,
          dailyResetExecuted,
          followUpsDue,
          errors,
        );
        campaignsProcessed.push(summary);
      }
    } catch (err) {
      errors.push(`list_campaigns: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.tickCount += 1;
    const finishedAt = new Date(this.clock.now()).toISOString();
    const queuePressurePausedCount = campaignsProcessed.filter(
      (c) => c.queuePressurePaused,
    ).length;
    const report: DaemonTickReport = {
      tickNumber: this.tickCount,
      startedAt,
      finishedAt,
      utcDay,
      dailyResetExecuted,
      expiredLeasesSwept,
      queuePressurePausedCount,
      campaignsProcessed,
      followUpsDue,
      errors,
    };

    this.lastTickAt = finishedAt;
    this.lastTickReport = report;
    this.emit(errors.length > 0 ? "tick_error" : "tick_completed", {
      tickNumber: report.tickNumber,
      dailyResetExecuted,
      expiredLeasesSwept,
      queuePressurePausedCount,
      followUpsDueCount: followUpsDue.length,
      campaignsCount: campaignsProcessed.length,
      errorsCount: errors.length,
    });
    return report;
  }

  private async readCampaignStopStats(campaign: Campaign): Promise<CampaignStopStats> {
    if (typeof this.store.getCampaignStopStats === "function") {
      return this.store.getCampaignStopStats(campaign.id);
    }

    const [messages, humans] = await Promise.all([
      this.store.listOutreachMessages({ campaignId: campaign.id }),
      this.store.listHumans({ city: campaign.city }),
    ]);
    const sentOrBlocked = messages.filter(
      (m) =>
        m.status === "sent" ||
        m.status === "delivered" ||
        m.status === "replied" ||
        m.status === "blocked_stop",
    );
    const campaignHumanIds = new Set(
      messages.map((m) => m.humanId).filter((id): id is string => Boolean(id)),
    );
    const campaignHumans = humans.filter((h) => campaignHumanIds.has(h.id));
    const stoppedMessages = messages.filter((m) => m.status === "blocked_stop").length;
    const stoppedHumans = campaignHumans.filter((h) => h.stopped).length;
    const denominator = Math.max(sentOrBlocked.length, campaignHumans.length);
    const numerator = Math.max(stoppedMessages, stoppedHumans);
    return {
      contactedHumans: denominator,
      stoppedHumans: numerator,
      stopRateBps: denominator > 0 ? Math.round((numerator / denominator) * 10_000) : 0,
    };
  }

  private async processCampaign(
    campaign: Campaign,
    utcDay: string,
    applyWeeklyDecay: boolean,
    followUpsDue: DaemonFollowUpItem[],
    errors: string[],
  ): Promise<DaemonCampaignTickSummary> {
    let currentCampaign = campaign;
    let stopRateBps = 0;
    let stopSpikeTriggeredLockdown = false;
    let banditArmsRebalanced = 0;
    let customTickExecuted = false;

    // The persisted maps are only authoritative once read. While hydration
    // has not succeeded, the paused-queue / emitted-follow-up / bandit
    // cadence maps hold only what loaded before the failure, so treating
    // them as empty would re-emit an already-emitted follow-up, rebalance
    // off-cadence, and send into a queue paused before the restart. Fail
    // closed for this tick (bandit, follow-ups, and the campaign tick all
    // gate on pressure.paused); the next tick retries hydration.
    const pressure = this.runtimeStateHydrated
      ? this.isQueuePaused(currentCampaign.city, currentCampaign.appId)
      : { paused: true, reason: "runtime_state_unhydrated" };

    try {
      const stats = await this.readCampaignStopStats(campaign);
      if (stats.contactedHumans >= this.minStopSamples) {
        stopRateBps = stats.stopRateBps;
        if (
          currentCampaign.riskDial !== "lockdown" &&
          stopRateExceedsCeiling(stats.contactedHumans, stats.stoppedHumans, this.maxStopRateBps)
        ) {
          currentCampaign = await this.store.setRiskDial(campaign.id, "lockdown", false);
          stopSpikeTriggeredLockdown = true;
          this.emit("risk_dial_lockdown", {
            campaignId: campaign.id,
            slug: campaign.slug,
            stopRateBps,
            contactedHumans: stats.contactedHumans,
            stoppedHumans: stats.stoppedHumans,
            thresholdBps: this.maxStopRateBps,
          });
        }
      }
    } catch (err) {
      errors.push(`stop_check(${campaign.id}): ${err instanceof Error ? err.message : String(err)}`);
    }

    if (
      currentCampaign.riskDial !== "lockdown" &&
      !pressure.paused &&
      this.store.listBanditArms &&
      (this.store.updateBanditArmsBatch || this.store.upsertBanditArm)
    ) {
      try {
        const storedArms = await this.store.listBanditArms(campaign.id);
        const nowMs = this.clock.now();
        const obsTotal = storedArms.reduce(
          (sum, arm) => sum + arm.totalContacts + arm.signups + arm.stopEvents,
          0,
        );
        const prevCadence = this.banditRebalanceState.get(campaign.id);
        const shouldRebalance =
          storedArms.length > 0 &&
          (prevCadence === undefined ||
            applyWeeklyDecay ||
            nowMs - prevCadence.lastMs >= this.banditRebalanceIntervalMs ||
            Math.abs(obsTotal - prevCadence.obsTotal) >= this.banditMinObservationDelta);
        if (shouldRebalance) {
          const allocatorArms = storedArms.map((arm) =>
            toAllocatorBanditArm(arm, currentCampaign),
          );
          const remainingCents = Math.max(
            0,
            currentCampaign.monthlyBudgetCents -
              currentCampaign.spentCents -
              currentCampaign.reservedCents,
          );
          const createdMs = Date.parse(currentCampaign.createdAt);
          const dayOfCampaign = Number.isFinite(createdMs)
            ? Math.max(1, Math.floor((nowMs - createdMs) / 86_400_000) + 1)
            : 1;
          let directNoShowRate = 0;
          if (typeof this.store.listTasks === "function") {
            const tasks = await this.paginateAll((limit, offset) =>
              this.store.listTasks!({ campaignId: campaign.id, limit, offset }),
            );
            const directTasks = tasks.filter(
              (t) =>
                (t.vendorChannel === "craigslist" || t.vendorChannel === "rentahuman") &&
                (t.status === "hired" ||
                  t.status === "shift_active" ||
                  t.status === "proof_submitted" ||
                  t.status === "proof_verified" ||
                  t.status === "payout_queued" ||
                  t.status === "paid" ||
                  t.status === "disputed" ||
                  t.status === "cancelled"),
            );
            if (directTasks.length > 0) {
              const noShows = directTasks.filter(
                (t) => t.status === "disputed" || t.status === "cancelled",
              ).length;
              directNoShowRate = Number((noShows / directTasks.length).toFixed(4));
            }
          }
          const demandMultipliers = Object.keys(this.latestDemandMultipliers).length > 0
            ? this.latestDemandMultipliers
            : undefined;
          const result = computeBanditAllocations({
            campaignId: campaign.id,
            arms: allocatorArms,
            availableCents: remainingCents,
            seed: `${campaign.id}:${utcDay}:${this.tickCount + 1}`,
            nowIso: new Date(nowMs).toISOString(),
            riskDial: currentCampaign.riskDial,
            billingArmed: currentCampaign.billingArmed,
            dayOfCampaign,
            directNoShowRate,
            ...(demandMultipliers ? { demandMultipliers } : {}),
            weeksElapsed: applyWeeklyDecay ? 1 / 7 : 0,
          });

          const batchUpdates: BanditArmBatchUpdate[] = [];
          for (const updated of result.arms) {
            const orig = storedArms.find(
              (a) => a.id === updated.id || a.armKey === updated.armKey,
            );
            const mappedStatus: BanditArm["status"] =
              updated.state === "halted_safety" || updated.state === "auto_killed"
                ? "killed"
                : updated.state === "paused_low_roi"
                  ? "paused"
                  : "active";
            const weight = Number((updated.allocatedShareBps / 10_000).toFixed(4));
            if (orig && this.store.updateBanditArmsBatch) {
              const unchanged =
                orig.alpha === updated.alpha &&
                orig.beta === updated.beta &&
                orig.weight === weight &&
                orig.status === mappedStatus;
              if (!unchanged) {
                batchUpdates.push({
                  id: orig.id,
                  alpha: updated.alpha,
                  beta: updated.beta,
                  weight,
                  status: mappedStatus,
                });
              }
            } else if (this.store.upsertBanditArm) {
              await this.store.upsertBanditArm({
                id: orig?.id ?? updated.id,
                campaignId: campaign.id,
                armKey: updated.armKey,
                label: updated.label,
                track: orig?.track ?? updated.track,
                desireLane: orig?.desireLane ?? updated.desireLane ?? null,
                alpha: updated.alpha,
                beta: updated.beta,
                weight,
                spendCents: updated.spentCents,
                signups: updated.verifiedT2Joins,
                verifiedOutcomes: updated.verifiedT3Matches,
                stopEvents: updated.stopCount,
                totalContacts: updated.exposures,
                status: mappedStatus,
              });
            }
            banditArmsRebalanced += 1;
          }

          if (batchUpdates.length > 0 && this.store.updateBanditArmsBatch) {
            await this.store.updateBanditArmsBatch(batchUpdates);
          }

          this.banditRebalanceState.set(campaign.id, { lastMs: nowMs, obsTotal });
          await this.persistRuntimeState(
            STATE_KEY_BANDIT_CADENCE,
            Object.fromEntries(this.banditRebalanceState.entries()),
            errors,
            true,
          );

          this.emit("bandit_rebalanced", {
            campaignId: campaign.id,
            armsCount: banditArmsRebalanced,
            totalAllocatedCents: result.totalAllocatedCents,
          });
        }
      } catch (err) {
        errors.push(`bandit(${campaign.id}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (currentCampaign.riskDial !== "lockdown" && !pressure.paused) {
      await this.scanCampaignFollowUps(currentCampaign, utcDay, followUpsDue, errors);
    }

    if (currentCampaign.riskDial !== "lockdown" && !pressure.paused && this.runCampaignTick) {
      try {
        await this.runCampaignTick(currentCampaign);
        customTickExecuted = true;
      } catch (err) {
        errors.push(`campaign_tick(${campaign.id}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      campaignId: campaign.id,
      slug: campaign.slug,
      stopRateBps,
      stopSpikeTriggeredLockdown,
      queuePressurePaused: pressure.paused,
      queuePressureReason: pressure.reason,
      banditArmsRebalanced,
      customTickExecuted,
    };
  }

  private async scanCampaignFollowUps(
    campaign: Campaign,
    utcDay: string,
    followUpsDue: DaemonFollowUpItem[],
    errors: string[],
  ): Promise<void> {
    const nowMs = this.clock.now();
    const thresholdMs = this.followUpDays * 86_400_000;
    const coldCap = maxUnansweredCold;

    const followUpHygieneEligible = async (contactEmail?: string | null): Promise<boolean> => {
      const normalized = contactEmail?.trim().toLowerCase();
      if (!normalized) return true;
      const hash = keyedContactHash("email", normalized, this.env);
      if (!hash) return true;
      if (typeof this.store.isContactSuppressed === "function") {
        const suppressed = await this.store.isContactSuppressed(hash).catch(() => null);
        if (suppressed) return false;
      }
      if (typeof this.store.getContactTouchpointStats === "function") {
        const stats = await this.store.getContactTouchpointStats(hash, nowMs).catch(() => null);
        if (stats && stats.unansweredColdStreak >= coldCap) return false;
      }
      return true;
    };

    const beforeFollowUpsCount = followUpsDue.length;
    if (typeof this.store.listBdDeals === "function") {
      try {
        const deals = await this.paginateAll((limit, offset) =>
          this.store.listBdDeals!({ campaignId: campaign.id, stage: "pitched", limit, offset }),
        );
        for (const deal of deals) {
          if (deal.stage !== "pitched") continue;
          const touchMs = Date.parse(deal.updatedAt || deal.createdAt);
          if (!Number.isFinite(touchMs) || nowMs - touchMs < thresholdMs) continue;
          const key = `bd:${deal.id}`;
          if (this.emittedFollowUps.get(key) === utcDay) continue;
          if (!(await followUpHygieneEligible(deal.contactEmail))) continue;
          const item: DaemonFollowUpItem = {
            kind: "bd",
            campaignId: campaign.id,
            entityId: deal.id,
            label: deal.venueName,
            daysSinceLastTouch: Math.floor((nowMs - touchMs) / 86_400_000),
          };
          try {
            if (this.onFollowUpDue) {
              await this.onFollowUpDue(item);
            }
            this.recordFollowUpEmitted(key, utcDay);
            followUpsDue.push(item);
            this.emit("follow_up_due", { ...item });
          } catch (itemErr) {
            errors.push(
              `bd_followup(${deal.id}): ${itemErr instanceof Error ? itemErr.message : String(itemErr)}`,
            );
          }
        }
      } catch (err) {
        errors.push(`bd_followups(${campaign.id}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (typeof this.store.listVipProspects === "function") {
      try {
        const prospects = await this.paginateAll((limit, offset) =>
          this.store.listVipProspects!({ campaignId: campaign.id, status: "invited", limit, offset }),
        );
        for (const vip of prospects) {
          if (vip.status !== "invited") continue;
          const touchMs = Date.parse(vip.updatedAt || vip.createdAt);
          if (!Number.isFinite(touchMs) || nowMs - touchMs < thresholdMs) continue;
          const key = `vip:${vip.id}`;
          if (this.emittedFollowUps.get(key) === utcDay) continue;
          if (!(await followUpHygieneEligible(vip.contactEmail))) continue;
          const item: DaemonFollowUpItem = {
            kind: "vip",
            campaignId: campaign.id,
            entityId: vip.id,
            label: vip.name,
            daysSinceLastTouch: Math.floor((nowMs - touchMs) / 86_400_000),
          };
          try {
            if (this.onFollowUpDue) {
              await this.onFollowUpDue(item);
            }
            this.recordFollowUpEmitted(key, utcDay);
            followUpsDue.push(item);
            this.emit("follow_up_due", { ...item });
          } catch (itemErr) {
            errors.push(
              `vip_followup(${vip.id}): ${itemErr instanceof Error ? itemErr.message : String(itemErr)}`,
            );
          }
        }
      } catch (err) {
        errors.push(`vip_followups(${campaign.id}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (followUpsDue.length > beforeFollowUpsCount) {
      await this.persistRuntimeState(
        STATE_KEY_EMITTED_FOLLOWUPS,
        Object.fromEntries(this.emittedFollowUps.entries()),
        errors,
        true,
      );
    }
  }

  private recordFollowUpEmitted(key: string, utcDay: string): void {
    if (this.emittedFollowUps.size >= 1024 && !this.emittedFollowUps.has(key)) {
      const oldest = this.emittedFollowUps.keys().next().value;
      if (oldest !== undefined) this.emittedFollowUps.delete(oldest);
    }
    this.emittedFollowUps.set(key, utcDay);
  }
}
