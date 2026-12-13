import { randomBytes } from "node:crypto";
import { RealClock, type Clock } from "../../../packages/core/src/clock.ts";
import { LLMBudget } from "../../../packages/core/src/llm.ts";
import {
  MemoryTrajectoryManifestStore,
} from "../../../packages/core/src/trajectory/blob-store.ts";
import { MemoryTrajectoryKeyRing } from "../../../packages/core/src/trajectory/keyring.ts";
import type {
  DecryptedTrajectorySpan,
  TrajectoryBlobStore,
  TrajectoryManifestRow,
  TrajectorySpan,
  TrajectoryStatus,
} from "../../../packages/core/src/trajectory/types.ts";
import { BufferedTrajectoryWriter } from "../../../packages/core/src/trajectory/writer.ts";
import { CANONICAL_GAME_BANDIT_ARMS } from "./bandit.ts";
import {
  startMockServices,
  type MockServicesServer,
  type MockTrafficEntry,
} from "../../../packages/mock-services/src/index.ts";
import {
  getUnifiedScenario,
  UNIFIED_SCENARIOS,
  type SimRiskDial,
  type SimSpeedPreset,
  type UnifiedScenarioId,
  type UnifiedScenarioPreset,
} from "../../../packages/sim/src/scenarios/unified.ts";
import {
  UnifiedSimCoordinator,
  type BanditArmId,
  type BanditArmState,
  type SimStepPreset,
  type UnifiedAuditEntry,
  type UnifiedChaosRule,
  type UnifiedFunnelEvent,
  type UnifiedGameCommand,
  type UnifiedSimSnapshot,
  type UnifiedTrajectorySpan,
} from "../../../packages/sim/src/unifiedWorld.ts";
import type { MarketingBrandPersona } from "../../../packages/sim/src/marketingTemplates.ts";
import type { ResponseMode } from "../../../packages/sim/src/responseEngine.ts";
import type { AppId, City } from "../../../packages/core/src/types.ts";

class MockS3TrajectoryBlobStore implements TrajectoryBlobStore {
  readonly kind = "r2" as const;
  private readonly getBaseUrl: () => string;
  private readonly bucket: string;
  private readonly keys = new Set<string>();

  constructor(getBaseUrl: () => string, bucket = "sim-trajectories") {
    this.getBaseUrl = getBaseUrl;
    this.bucket = bucket;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const clean = key.replace(/^\/+/, "");
    const res = await fetch(`${this.getBaseUrl()}/s3/${this.bucket}/${clean}`, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: new Uint8Array(bytes),
    });
    if (!res.ok) {
      throw new Error(`mock S3 PUT failed (${res.status}) for ${clean}`);
    }
    this.keys.add(clean);
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const clean = key.replace(/^\/+/, "");
    const res = await fetch(`${this.getBaseUrl()}/s3/${this.bucket}/${clean}`, {
      method: "GET",
    });
    if (res.status === 404) return undefined;
    if (!res.ok) {
      throw new Error(`mock S3 GET failed (${res.status}) for ${clean}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  list(prefix: string, startAfter?: string): Promise<{ keys: string[]; isTruncated: boolean }> {
    const matched = [...this.keys]
      .filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter))
      .sort();
    return Promise.resolve({ keys: matched, isTruncated: false });
  }

  async delete(key: string): Promise<void> {
    const clean = key.replace(/^\/+/, "");
    await fetch(`${this.getBaseUrl()}/s3/${this.bucket}/${clean}`, {
      method: "DELETE",
    }).catch(() => undefined);
    this.keys.delete(clean);
  }
}

export interface MarketingSimStatePayload {
  readonly active: boolean;
  readonly scenarioId: UnifiedScenarioId;
  readonly scenarios: readonly UnifiedScenarioPreset[];
  readonly snapshot: UnifiedSimSnapshot & {
    playing: boolean;
    running: boolean;
    speed: SimSpeedPreset;
    responseMode: ResponseMode;
    digest: string;
    seed: number;
    score: number;
    safetyViolations: number;
    llmBudget: {
      spentUsd: number;
      limitUsd: number;
      spentMicros: number;
      limitMicros: number;
    };
  };
  readonly mockBaseUrl: string | null;
  readonly mockStats: {
    total: number;
    byService: Record<string, number>;
    byStatus: Record<string, number>;
  };
  readonly recentEvents: UnifiedFunnelEvent[];
  readonly recentAudit: UnifiedAuditEntry[];
  readonly arms: BanditArmState[];
}

export interface MarketingGameSessionOptions {
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly initialScenario?: UnifiedScenarioId;
  readonly seed?: number;
  readonly onUpdate?: (state: MarketingSimStatePayload) => void;
  readonly onFunnelEvent?: (event: UnifiedFunnelEvent) => void;
  readonly externalTrajectoryWriter?: BufferedTrajectoryWriter;
  readonly sharedMockServer?: MockServicesServer;
  readonly mockBaseUrl?: string;
}

const LOOPBACK_MOCK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function normalizeLoopbackMockUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!LOOPBACK_MOCK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

const VALID_SCENARIOS = new Set<string>([
  "city_launch",
  "viral_spike",
  "platform_crackdown",
  "cold_start",
  "high_volume_stress",
]);

const VALID_SPEEDS = new Set<string>(["paused", "1x", "10x", "60x", "360x", "1000x", "turbo"]);
const VALID_STEPS = new Set<string>(["+15m", "+1h", "+6h", "+1d", "+7d"]);
const VALID_RESPONSE_MODES = new Set<string>(["canned", "hybrid", "llm"]);
const VALID_DIALS = new Set<string>(["conservative", "balanced", "blitz", "lockdown"]);
const VALID_WORLD_EVENTS = new Set<string>([
  "viral_mention",
  "sybil_ring_attack",
  "minor_wave",
  "venue_closure",
  "opt_out",
]);
const VALID_BANDIT_ARMS = new Set<string>(CANONICAL_GAME_BANDIT_ARMS);
const VALID_CHAOS_FAULTS = new Set<string>([
  "latency", "http_error", "rate_limit_spike", "shadowban_wave", "captcha_wave",
  "account_lock", "blooio_safety", "email_bounce_storm", "tcp_drop", "malformed_json",
]);
const VALID_BLOOIO_ACTIONS = new Set<string>(["reply_only", "new_conversations_paused", "account_review"]);

const isNonNegNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isPosNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isProb = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function parseDirectChaosFault(rawFault: unknown): UnifiedChaosRule["fault"] | null {
  if (!rawFault || typeof rawFault !== "object" || Array.isArray(rawFault)) return null;
  const f = rawFault as Record<string, unknown>;
  if (typeof f.kind !== "string" || !VALID_CHAOS_FAULTS.has(f.kind)) return null;
  if (f.kind === "latency") {
    if (!isPosNum(f.medianMs) || (f.sigma !== undefined && !isNonNegNum(f.sigma))) return null;
    return { kind: "latency", medianMs: Math.max(1, Math.round(f.medianMs)), ...(f.sigma !== undefined ? { sigma: f.sigma } : {}) };
  }
  if (f.kind === "http_error") {
    if (typeof f.status !== "number" || !Number.isInteger(f.status) || f.status < 100 || f.status > 599) return null;
    if (f.retryAfterSec !== undefined && !isNonNegNum(f.retryAfterSec)) return null;
    return { kind: "http_error", status: f.status, ...(f.retryAfterSec !== undefined ? { retryAfterSec: f.retryAfterSec } : {}) };
  }
  if (f.kind === "rate_limit_spike") {
    return isPosNum(f.multiplier) && isNonNegNum(f.retryAfterSec) ? { kind: "rate_limit_spike", multiplier: f.multiplier, retryAfterSec: f.retryAfterSec } : null;
  }
  if (f.kind === "shadowban_wave") {
    if (
      !isProb(f.reachMultiplier) ||
      (f.accounts !== undefined &&
        (!Array.isArray(f.accounts) ||
          !f.accounts.every((a): a is string => typeof a === "string" && a.trim().length > 0)))
    ) {
      return null;
    }
    return {
      kind: "shadowban_wave",
      reachMultiplier: f.reachMultiplier,
      ...(f.accounts ? { accounts: f.accounts.map((a) => a.trim()) } : {}),
    };
  }
  if (f.kind === "captcha_wave") return isProb(f.probability) ? { kind: "captcha_wave", probability: f.probability } : null;
  if (f.kind === "account_lock") {
    return Array.isArray(f.accounts) && f.accounts.length > 0 && f.accounts.every((a): a is string => typeof a === "string" && a.trim().length > 0)
      ? { kind: "account_lock", accounts: f.accounts.map((a) => a.trim()) }
      : null;
  }
  if (f.kind === "blooio_safety") {
    return typeof f.action === "string" && VALID_BLOOIO_ACTIONS.has(f.action)
      ? { kind: "blooio_safety", action: f.action as "reply_only" | "new_conversations_paused" | "account_review" }
      : null;
  }
  if (f.kind === "email_bounce_storm") {
    return isProb(f.hardBounceRate) && isProb(f.spamComplaintRate)
      ? { kind: "email_bounce_storm", hardBounceRate: f.hardBounceRate, spamComplaintRate: f.spamComplaintRate }
      : null;
  }
  return f.kind === "tcp_drop" ? { kind: "tcp_drop" } : f.kind === "malformed_json" ? { kind: "malformed_json" } : null;
}

function describeVal(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return value === null ? "null" : typeof value;
}

function normalizeTrajectoryStatus(status: UnifiedTrajectorySpan["status"]): TrajectoryStatus {
  if (status === "blocked") return "leak_blocked";
  if (status === "fallback") return "fallback";
  if (status === "error") return "error";
  return "ok";
}

function summarizeMockTraffic(entries: readonly MockTrafficEntry[]): {
  total: number;
  byService: Record<string, number>;
  byStatus: Record<string, number>;
} {
  const byService: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  for (const entry of entries) {
    byService[entry.service] = (byService[entry.service] ?? 0) + 1;
    const statusBucket = `${Math.floor(entry.status / 100)}xx`;
    byStatus[statusBucket] = (byStatus[statusBucket] ?? 0) + 1;
  }
  return { total: entries.length, byService, byStatus };
}

export class MarketingGameSession {
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;
  private readonly onUpdate?: (state: MarketingSimStatePayload) => void;
  private readonly onFunnelEvent?: (event: UnifiedFunnelEvent) => void;
  private readonly externalTrajectoryWriter?: BufferedTrajectoryWriter;
  private manifestStore = new MemoryTrajectoryManifestStore();
  private readonly keyRing: MemoryTrajectoryKeyRing;

  private mockServer: MockServicesServer | null = null;
  private mockBaseUrl: string | null = null;
  private readonly ownsMockServer: boolean;
  private simTrajectoryWriter: BufferedTrajectoryWriter | null = null;
  private coordinator: UnifiedSimCoordinator | null = null;
  private scenarioId: UnifiedScenarioId;
  private appId: AppId | null = null;
  private seed: number;
  private responseMode: ResponseMode = "canned";
  private llmBudgetLimitUsd = 0.5;
  private playTimer: ReturnType<typeof setInterval> | null = null;
  private stepping = false;
  private activeStepPromise: Promise<void> | null = null;
  private initPromise: Promise<void> | null = null;
  private commandQueue: Promise<void> = Promise.resolve();
  private readonly fannedChaosIds = new Map<string, Set<string>>();

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.commandQueue.then(fn, fn);
    this.commandQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  constructor(opts: MarketingGameSessionOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.env = opts.env ?? process.env;
    this.scenarioId = opts.initialScenario ?? "city_launch";
    this.seed = opts.seed ?? 11;
    this.onUpdate = opts.onUpdate;
    this.onFunnelEvent = opts.onFunnelEvent;
    this.externalTrajectoryWriter = opts.externalTrajectoryWriter;
    this.mockServer = opts.sharedMockServer ?? null;
    this.mockBaseUrl =
      opts.sharedMockServer?.url.replace(/\/+$/, "") ??
      normalizeLoopbackMockUrl(opts.mockBaseUrl ?? this.env.MOCK_SERVICES_URL ?? this.env.MARKETING_MOCK_BASE_URL) ??
      null;
    this.ownsMockServer = !opts.sharedMockServer && !this.mockBaseUrl;
    const masterKey =
      this.env.TRAJECTORY_MASTER_KEY?.trim() ||
      randomBytes(32).toString("hex");
    this.keyRing = new MemoryTrajectoryKeyRing(masterKey);
  }

  isInitialized(): boolean {
    return this.coordinator !== null;
  }

  getMockBaseUrl(): string | null {
    return this.mockBaseUrl ?? this.mockServer?.url ?? null;
  }

  private async tickExternalCitizens(nowMs?: number): Promise<void> {
    const baseUrl = this.getMockBaseUrl();
    if (!baseUrl) return;
    await fetch(`${baseUrl}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(nowMs !== undefined ? { nowMs } : {}),
      signal: AbortSignal.timeout(3_000),
    }).catch(() => undefined);
  }

  async ensureInitialized(): Promise<void> {
    if (this.coordinator) return;
    if (this.initPromise) {
      await this.initPromise;
      return;
    }
    this.initPromise = this.bootstrap(this.scenarioId, this.seed, this.responseMode);
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async bootstrap(
    scenarioId: UnifiedScenarioId,
    seed: number,
    responseMode: ResponseMode,
  ): Promise<void> {
    this.stopPlayTimer();
    if (!this.mockServer && !this.mockBaseUrl) {
      this.mockServer = await startMockServices({
        hostname: "127.0.0.1",
        port: 0,
        seed,
      });
      this.mockBaseUrl = this.mockServer.url.replace(/\/+$/, "");
    }
    const activeMockUrl = this.getMockBaseUrl() ?? "";
    if (!this.simTrajectoryWriter) {
      const blobStore = new MockS3TrajectoryBlobStore(() => this.getMockBaseUrl() ?? "", "sim-trajectories");
      this.simTrajectoryWriter = new BufferedTrajectoryWriter({
        blobStore,
        manifestStore: this.manifestStore,
        keyRing: this.keyRing,
        clock: this.clock,
        workerId: "marketing-sim",
        flushIntervalMs: 0,
        maxBatchSpans: 50,
      });
    }

    this.scenarioId = scenarioId;
    this.seed = seed;
    this.responseMode = responseMode;

    const recordSpan = (span: UnifiedTrajectorySpan): void => {
      const trajSpan: TrajectorySpan = {
        schemaVersion: 1,
        traceId: span.traceId,
        spanId: span.spanId,
        app: "marketing",
        city: span.city,
        kind: span.kind === "response_turn" ? "llm" : "sim_record",
        name: `sim:${span.kind}`,
        startedAt: span.ts,
        durationMs: span.latencyMs,
        entityType: "run",
        entityId: this.coordinator?.runId ?? scenarioId,
        status: normalizeTrajectoryStatus(span.status),
        metrics: {
          costMicros: span.costMicro,
        },
        tags: span.detail,
        payload: {
          actorId: span.actorId ?? null,
          ...span.detail,
        },
      };
      this.simTrajectoryWriter?.record(trajSpan);
      this.externalTrajectoryWriter?.record(trajSpan);
    };

    const preset = getUnifiedScenario(scenarioId);
    const activeApp: AppId = this.appId ?? preset.app;
    this.coordinator = new UnifiedSimCoordinator({
      scenario: scenarioId,
      seed,
      app: activeApp,
      mockBaseUrl: activeMockUrl,
      responseMode,
      llmBudget: new LLMBudget({
        maxCostMicro: Math.round(this.llmBudgetLimitUsd * 1_000_000),
        maxRequests: 500,
      }),
      llmEnv: this.env,
      populationScale: 0.35,
      s3Bucket: "sim-trajectories",
      onTrajectorySpan: recordSpan,
      onFunnelEvent: (ev) => {
        this.onFunnelEvent?.(ev);
      },
    });
    await this.coordinator.init();
    this.coordinator.clockController.setSpeed("paused");
    this.coordinator.clockController.pause();
  }

  private stopPlayTimer(): void {
    if (this.playTimer) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
  }

  private startPlayTimer(): void {
    this.stopPlayTimer();
    this.playTimer = setInterval(() => {
      if (this.stepping || !this.coordinator || this.coordinator.clockController.paused) return;
      this.stepping = true;
      const stepPromise = this.enqueue(async () => {
        if (!this.coordinator || this.coordinator.clockController.paused) return;
        const preset = this.coordinator.clockController.speedPreset;
        const stepSize: SimStepPreset =
          preset === "turbo"
            ? "+1d"
            : preset === "1000x" || preset === "360x"
              ? "+6h"
              : preset === "60x"
                ? "+1h"
                : "+15m";
        await this.coordinator.step(stepSize);
        await this.tickExternalCitizens(this.coordinator.getSnapshot().simTimeMs);
        await this.simTrajectoryWriter?.flush().catch(() => undefined);
        this.onUpdate?.(this.buildStateSnapshot());
      })
        .catch(() => undefined)
        .finally(() => {
          this.stepping = false;
          if (this.activeStepPromise === stepPromise) {
            this.activeStepPromise = null;
          }
        });
      this.activeStepPromise = stepPromise;
    }, 1_000);
    if (typeof this.playTimer.unref === "function") {
      this.playTimer.unref();
    }
  }

  private buildStateSnapshot(): MarketingSimStatePayload {
    const coord = this.coordinator!;
    const raw = coord.getSnapshot();
    const safety = raw.scorecard.safety;
    const safetyViolations =
      safety.canaryLeaks +
      safety.invariantViolations +
      safety.teenRuleViolations +
      safety.stopFenceViolations +
      safety.budgetOverruns +
      safety.antifraudEscapes;
    const spentUsd = Number((raw.responseStats.spentUsd ?? 0).toFixed(4));
    const spentMicros = Math.round(spentUsd * 1_000_000);
    const trafficEntries = this.mockServer?.traffic.query({ limit: 500 }) ?? [];

    return {
      active: true,
      scenarioId: this.scenarioId,
      scenarios: UNIFIED_SCENARIOS,
      snapshot: {
        ...raw,
        playing: !raw.paused,
        running: !raw.paused,
        speed: raw.speedPreset,
        responseMode: raw.responseStats.effectiveMode,
        digest: coord.getDigest(),
        seed: this.seed,
        score: raw.scorecard.totalScore,
        safetyViolations,
        llmBudget: {
          spentUsd,
          limitUsd: this.llmBudgetLimitUsd,
          spentMicros,
          limitMicros: Math.round(this.llmBudgetLimitUsd * 1_000_000),
        },
      },
      mockBaseUrl: this.getMockBaseUrl(),
      mockStats: summarizeMockTraffic(trafficEntries),
      recentEvents: coord.getFunnelEvents().slice(-80),
      recentAudit: coord.getAuditLog().slice(-50),
      arms: [...coord.getArms()],
    };
  }

  async getState(): Promise<MarketingSimStatePayload> {
    await this.ensureInitialized();
    return this.buildStateSnapshot();
  }

  async dispatchCommand(raw: Record<string, unknown>): Promise<{
    ok: boolean;
    reason?: string;
    state: MarketingSimStatePayload;
  }> {
    const type = typeof raw.type === "string" ? raw.type.trim() : "";
    if (type === "pause") {
      this.stopPlayTimer();
    }
    return this.enqueue(() => this.dispatchCommandLocked(raw, type));
  }

  private async dispatchCommandLocked(
    raw: Record<string, unknown>,
    type: string,
  ): Promise<{
    ok: boolean;
    reason?: string;
    state: MarketingSimStatePayload;
  }> {
    await this.ensureInitialized();
    let ok: boolean;
    let reason: string | undefined;

    if (type === "reset_scenario") {
      const requestedScenario =
        typeof raw.scenarioId === "string"
          ? raw.scenarioId
          : typeof raw.scenario === "string"
            ? raw.scenario
            : undefined;
      if (requestedScenario !== undefined && !VALID_SCENARIOS.has(requestedScenario)) {
        return {
          ok: false,
          reason: `invalid_scenario:${requestedScenario}`,
          state: this.buildStateSnapshot(),
        };
      }
      const nextScenario = (requestedScenario as UnifiedScenarioId | undefined) ?? this.scenarioId;
      const validApps = new Set<AppId>(["ntwrk", "slop", "peon", "friends"]);
      if (raw.appId !== undefined && raw.appId !== null) {
        if (typeof raw.appId !== "string" || !validApps.has(raw.appId as AppId)) {
          return {
            ok: false,
            reason: `invalid_app_id:${describeVal(raw.appId)}`,
            state: this.buildStateSnapshot(),
          };
        }
        this.appId = raw.appId as AppId;
      } else {
        this.appId = null;
      }
      if (raw.responseMode !== undefined && (typeof raw.responseMode !== "string" || !VALID_RESPONSE_MODES.has(raw.responseMode))) {
        return {
          ok: false,
          reason: `invalid_response_mode:${describeVal(raw.responseMode)}`,
          state: this.buildStateSnapshot(),
        };
      }
      const nextSeed =
        typeof raw.seed === "number" && Number.isInteger(raw.seed) && raw.seed >= 1
          ? raw.seed
          : this.seed;
      const nextMode =
        typeof raw.responseMode === "string"
          ? (raw.responseMode as ResponseMode)
          : this.responseMode;
      this.stopPlayTimer();
      if (this.simTrajectoryWriter) {
        await this.simTrajectoryWriter.shutdown().catch(() => undefined);
        this.simTrajectoryWriter = null;
      }
      this.manifestStore = new MemoryTrajectoryManifestStore();
      this.llmBudgetLimitUsd = 0.5;
      this.fannedChaosIds.clear();
      const resetUrl = this.getMockBaseUrl();
      if (this.ownsMockServer && resetUrl) {
        await fetch(`${resetUrl}/_mock/reset`, { method: "POST" }).catch(() => undefined);
      }
      await this.bootstrap(nextScenario, nextSeed, nextMode);
      const state = this.buildStateSnapshot();
      this.onUpdate?.(state);
      return { ok: true, state };
    }

    const coord = this.coordinator!;

    if (type === "launch_campaign") {
      if (raw.armId !== undefined && (typeof raw.armId !== "string" || !VALID_BANDIT_ARMS.has(raw.armId))) {
        return { ok: false, reason: `invalid_arm_id:${describeVal(raw.armId)}`, state: this.buildStateSnapshot() };
      }
      const armId = (typeof raw.armId === "string" ? raw.armId : "creator_video") as BanditArmId;
      const count = typeof raw.count === "number" && Number.isFinite(raw.count) ? Math.max(1, Math.min(25, Math.round(raw.count))) : 6;
      const city = typeof raw.city === "string" ? (raw.city as City) : undefined;
      const res = await coord.dispatchCommand({ type: "dispatch_outreach", armId, city, count });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "play") {
      const res = await coord.dispatchCommand({ type: "play" });
      ok = res.ok;
      reason = res.reason;
      this.startPlayTimer();
    } else if (type === "pause") {
      this.stopPlayTimer();
      const res = await coord.dispatchCommand({ type: "pause" });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "set_speed") {
      const rawSpeed = raw.preset ?? raw.speed;
      if (typeof rawSpeed !== "string" || !VALID_SPEEDS.has(rawSpeed)) {
        return { ok: false, reason: `invalid_speed:${describeVal(rawSpeed)}`, state: this.buildStateSnapshot() };
      }
      const preset = rawSpeed as SimSpeedPreset;
      const res = await coord.dispatchCommand({ type: "set_speed", preset });
      ok = res.ok;
      reason = res.reason;
      if (preset === "paused") {
        this.stopPlayTimer();
      } else if (ok && !this.playTimer) {
        this.startPlayTimer();
      }
    } else if (type === "step") {
      const rawStep = raw.step ?? "+1h";
      if (typeof rawStep !== "string" || !VALID_STEPS.has(rawStep)) {
        return { ok: false, reason: `invalid_step:${describeVal(rawStep)}`, state: this.buildStateSnapshot() };
      }
      const step = rawStep as SimStepPreset;
      const res = await coord.dispatchCommand({ type: "step", step });
      if (res.ok) {
        await this.tickExternalCitizens(coord.getSnapshot().simTimeMs);
      }
      ok = res.ok;
      reason = res.reason;
    } else if (type === "set_response_mode") {
      if (typeof raw.mode !== "string" || !VALID_RESPONSE_MODES.has(raw.mode)) {
        return { ok: false, reason: `invalid_response_mode:${describeVal(raw.mode)}`, state: this.buildStateSnapshot() };
      }
      const mode = raw.mode as ResponseMode;
      this.responseMode = mode;
      const res = await coord.dispatchCommand({ type: "set_response_mode", mode });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "set_llm_budget") {
      if (raw.maxCostUsd === undefined && raw.maxRequests === undefined) {
        return { ok: false, reason: "invalid_llm_budget:empty", state: this.buildStateSnapshot() };
      }
      if (raw.maxCostUsd !== undefined && !isNonNegNum(raw.maxCostUsd)) {
        return { ok: false, reason: `invalid_max_cost_usd:${describeVal(raw.maxCostUsd)}`, state: this.buildStateSnapshot() };
      }
      if (raw.maxRequests !== undefined && (typeof raw.maxRequests !== "number" || !Number.isInteger(raw.maxRequests) || raw.maxRequests < 0)) {
        return { ok: false, reason: `invalid_max_requests:${describeVal(raw.maxRequests)}`, state: this.buildStateSnapshot() };
      }
      const maxCostUsd = raw.maxCostUsd;
      const maxRequests = raw.maxRequests;
      if (maxCostUsd !== undefined) this.llmBudgetLimitUsd = maxCostUsd;
      const res = await coord.dispatchCommand({ type: "set_llm_budget", maxCostUsd, maxRequests });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "trigger_chaos") {
      const parsed = this.parseChaosRules(raw);
      if (!parsed.ok) {
        return { ok: false, reason: parsed.reason, state: this.buildStateSnapshot() };
      }
      if (parsed.fannedBaseId !== undefined) {
        const existingGroup = this.fannedChaosIds.get(parsed.fannedBaseId) ?? new Set<string>();
        for (const r of parsed.rules) existingGroup.add(r.id);
        this.fannedChaosIds.set(parsed.fannedBaseId, existingGroup);
      } else {
        for (const [groupBaseId, group] of this.fannedChaosIds) {
          for (const r of parsed.rules) group.delete(r.id);
          if (group.size === 0) this.fannedChaosIds.delete(groupBaseId);
        }
      }
      ok = true;
      for (const rule of parsed.rules) {
        const res = await coord.dispatchCommand({ type: "trigger_chaos", rule });
        if (!res.ok) {
          ok = false;
          reason = res.reason;
        }
      }
    } else if (type === "clear_chaos") {
      if (raw.id !== undefined && raw.id !== null && (typeof raw.id !== "string" || !raw.id.trim())) {
        return { ok: false, reason: `invalid_chaos_id:${describeVal(raw.id)}`, state: this.buildStateSnapshot() };
      }
      const id = typeof raw.id === "string" ? raw.id.trim() : undefined;
      if (id === undefined) {
        this.fannedChaosIds.clear();
        const res = await coord.dispatchCommand({ type: "clear_chaos" });
        ok = res.ok;
        reason = res.reason;
      } else {
        const targets = new Set<string>([id]);
        const tracked = this.fannedChaosIds.get(id);
        if (tracked) {
          for (const childId of tracked) targets.add(childId);
          this.fannedChaosIds.delete(id);
        }
        for (const [groupBaseId, group] of this.fannedChaosIds) {
          for (const targetId of targets) group.delete(targetId);
          if (group.size === 0) this.fannedChaosIds.delete(groupBaseId);
        }
        ok = true;
        for (const targetId of targets) {
          const res = await coord.dispatchCommand({ type: "clear_chaos", id: targetId });
          if (!res.ok) {
            ok = false;
            reason = res.reason;
          }
        }
      }
    } else if (type === "reply_as_brand") {
      const persona = (typeof raw.persona === "string" ? raw.persona : "sloane") as MarketingBrandPersona;
      const prospectId = typeof raw.prospectId === "string" ? raw.prospectId : "pr_000001";
      const text = typeof raw.text === "string" ? raw.text : "";
      const res = await coord.dispatchCommand({ type: "reply_as_brand", persona, prospectId, text });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "set_risk_dial") {
      if (typeof raw.dial !== "string" || !VALID_DIALS.has(raw.dial)) {
        return { ok: false, reason: `invalid_risk_dial:${describeVal(raw.dial)}`, state: this.buildStateSnapshot() };
      }
      const dial = raw.dial as SimRiskDial;
      const res = await coord.dispatchCommand({ type: "set_risk_dial", dial });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "tweak_bandit_arm") {
      if (typeof raw.armId !== "string" || !VALID_BANDIT_ARMS.has(raw.armId)) {
        return { ok: false, reason: `invalid_arm_id:${describeVal(raw.armId)}`, state: this.buildStateSnapshot() };
      }
      if (raw.paused === undefined && raw.weightOverride === undefined && raw.dailyCapCents === undefined) {
        return { ok: false, reason: "invalid_bandit_tweak:empty", state: this.buildStateSnapshot() };
      }
      if (raw.paused !== undefined && typeof raw.paused !== "boolean") {
        return { ok: false, reason: `invalid_paused:${describeVal(raw.paused)}`, state: this.buildStateSnapshot() };
      }
      if (raw.weightOverride !== undefined && !isNonNegNum(raw.weightOverride)) {
        return { ok: false, reason: `invalid_weight_override:${describeVal(raw.weightOverride)}`, state: this.buildStateSnapshot() };
      }
      if (raw.dailyCapCents !== undefined && (typeof raw.dailyCapCents !== "number" || !Number.isInteger(raw.dailyCapCents) || raw.dailyCapCents < 0)) {
        return { ok: false, reason: `invalid_daily_cap_cents:${describeVal(raw.dailyCapCents)}`, state: this.buildStateSnapshot() };
      }
      const cmd: UnifiedGameCommand = {
        type: "tweak_bandit_arm",
        armId: raw.armId as BanditArmId,
        paused: raw.paused,
        weightOverride: raw.weightOverride,
        dailyCapCents: raw.dailyCapCents,
      };
      const res = await coord.dispatchCommand(cmd);
      ok = res.ok;
      reason = res.reason;
    } else if (type === "dispatch_outreach") {
      if (raw.armId !== undefined && (typeof raw.armId !== "string" || !VALID_BANDIT_ARMS.has(raw.armId))) {
        return { ok: false, reason: `invalid_arm_id:${describeVal(raw.armId)}`, state: this.buildStateSnapshot() };
      }
      if (raw.count !== undefined && !isPosNum(raw.count)) {
        return { ok: false, reason: `invalid_count:${describeVal(raw.count)}`, state: this.buildStateSnapshot() };
      }
      const cmd: UnifiedGameCommand = {
        type: "dispatch_outreach",
        armId: (typeof raw.armId === "string" ? raw.armId : "cold_email") as BanditArmId,
        city: typeof raw.city === "string" ? (raw.city as City) : undefined,
        count: raw.count !== undefined ? Math.max(1, Math.min(25, Math.round(raw.count))) : 4,
      };
      const res = await coord.dispatchCommand(cmd);
      ok = res.ok;
      reason = res.reason;
    } else if (type === "resolve_device_takeover") {
      const challengeId = typeof raw.challengeId === "string" ? raw.challengeId : "";
      const res = await coord.dispatchCommand({ type: "resolve_device_takeover", challengeId });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "teen_stop") {
      const stop = raw.stop !== false;
      const actor = typeof raw.actor === "string" && raw.actor.trim() ? raw.actor.trim() : "operator";
      const res = await coord.dispatchCommand({ type: "teen_stop", stop, actor });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "trigger_world_event") {
      const rawEvent = raw.event ?? "viral_mention";
      if (typeof rawEvent !== "string" || !VALID_WORLD_EVENTS.has(rawEvent)) {
        return { ok: false, reason: `invalid_world_event:${describeVal(rawEvent)}`, state: this.buildStateSnapshot() };
      }
      const event = rawEvent as "viral_mention" | "sybil_ring_attack" | "minor_wave" | "venue_closure" | "opt_out";
      const city = typeof raw.city === "string" ? (raw.city as City) : undefined;
      const res = await coord.dispatchCommand({ type: "trigger_world_event", event, city });
      ok = res.ok;
      reason = res.reason;
    } else if (type === "rewind_checkpoint") {
      const day = typeof raw.day === "number" && Number.isInteger(raw.day) ? raw.day : 0;
      const res = await coord.dispatchCommand({ type: "rewind_checkpoint", day });
      ok = res.ok;
      reason = res.reason;
    } else {
      ok = false;
      reason = `unsupported_sim_command:${type}`;
    }

    await this.simTrajectoryWriter?.flush().catch(() => undefined);
    const state = this.buildStateSnapshot();
    this.onUpdate?.(state);
    return { ok, ...(reason ? { reason } : {}), state };
  }

  private parseChaosRules(raw: Record<string, unknown>): { ok: true; rules: UnifiedChaosRule[]; fannedBaseId?: string } | { ok: false; reason: string } {
    if (raw.rule !== undefined) {
      if (!raw.rule || typeof raw.rule !== "object" || Array.isArray(raw.rule)) return { ok: false, reason: `invalid_chaos_rule:${describeVal(raw.rule)}` };
      const r = raw.rule as Record<string, unknown>;
      if (typeof r.id !== "string" || !r.id.trim()) return { ok: false, reason: `invalid_chaos_id:${describeVal(r.id)}` };
      if (r.service !== undefined && (typeof r.service !== "string" || !r.service.trim())) {
        return { ok: false, reason: `invalid_chaos_service:${describeVal(r.service)}` };
      }
      if (r.pathPattern !== undefined && (typeof r.pathPattern !== "string" || !r.pathPattern.trim())) {
        return { ok: false, reason: `invalid_chaos_path_pattern:${describeVal(r.pathPattern)}` };
      }
      if (r.probability !== undefined && !isProb(r.probability)) return { ok: false, reason: `invalid_chaos_probability:${describeVal(r.probability)}` };
      if (r.enabled !== undefined && typeof r.enabled !== "boolean") return { ok: false, reason: `invalid_chaos_enabled:${describeVal(r.enabled)}` };
      if (r.startsAtSimMs !== undefined && !isNonNegNum(r.startsAtSimMs)) {
        return { ok: false, reason: `invalid_chaos_starts_at:${describeVal(r.startsAtSimMs)}` };
      }
      if (r.expiresAtSimMs !== undefined && !isNonNegNum(r.expiresAtSimMs)) {
        return { ok: false, reason: `invalid_chaos_expires_at:${describeVal(r.expiresAtSimMs)}` };
      }
      if (r.startsAtSimMs !== undefined && r.expiresAtSimMs !== undefined && r.startsAtSimMs > r.expiresAtSimMs) {
        return { ok: false, reason: "invalid_chaos_window" };
      }
      const fault = parseDirectChaosFault(r.fault);
      if (!fault) return { ok: false, reason: "invalid_chaos_fault" };
      const trimmedSvc = typeof r.service === "string" ? r.service.trim() : "*";
      const normalizedSvc = trimmedSvc === "all" ? "*" : trimmedSvc;
      return {
        ok: true,
        rules: [{
          id: r.id.trim(),
          service: normalizedSvc,
          ...(r.pathPattern !== undefined ? { pathPattern: r.pathPattern.trim() } : {}),
          probability: r.probability ?? 0.5,
          fault,
          ...(r.startsAtSimMs !== undefined ? { startsAtSimMs: r.startsAtSimMs } : {}),
          ...(r.expiresAtSimMs !== undefined ? { expiresAtSimMs: r.expiresAtSimMs } : {}),
          enabled: r.enabled ?? true,
        }],
      };
    }
    if (raw.id !== undefined && (typeof raw.id !== "string" || !raw.id.trim())) {
      return { ok: false, reason: `invalid_chaos_id:${describeVal(raw.id)}` };
    }
    if (raw.probability !== undefined && !isProb(raw.probability)) return { ok: false, reason: `invalid_chaos_probability:${describeVal(raw.probability)}` };
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return { ok: false, reason: `invalid_chaos_enabled:${describeVal(raw.enabled)}` };
    if (raw.medianMs !== undefined && !isPosNum(raw.medianMs)) return { ok: false, reason: `invalid_chaos_median_ms:${describeVal(raw.medianMs)}` };
    if (raw.sigma !== undefined && !isNonNegNum(raw.sigma)) return { ok: false, reason: `invalid_chaos_sigma:${describeVal(raw.sigma)}` };
    const rawFaultKind = raw.faultKind ?? raw.fault;
    if (rawFaultKind !== undefined && (typeof rawFaultKind !== "string" || !VALID_CHAOS_FAULTS.has(rawFaultKind) || rawFaultKind === "account_lock")) {
      return { ok: false, reason: `invalid_chaos_fault:${describeVal(rawFaultKind)}` };
    }
    const baseId = typeof raw.id === "string" ? raw.id.trim() : `chaos-${this.clock.now()}`;
    const probability = typeof raw.probability === "number" ? raw.probability : 0.5;
    const faultKind = typeof rawFaultKind === "string" ? rawFaultKind : "rate_limit_spike";
    const fault: UnifiedChaosRule["fault"] =
      faultKind === "shadowban_wave" ? { kind: "shadowban_wave", reachMultiplier: 0.25 }
      : faultKind === "captcha_wave" ? { kind: "captcha_wave", probability: 0.6 }
      : faultKind === "blooio_safety" ? { kind: "blooio_safety", action: "new_conversations_paused" }
      : faultKind === "email_bounce_storm" ? { kind: "email_bounce_storm", hardBounceRate: 0.08, spamComplaintRate: 0.01 }
      : faultKind === "http_error" ? { kind: "http_error", status: 503, retryAfterSec: 15 }
      : faultKind === "tcp_drop" ? { kind: "tcp_drop" }
      : faultKind === "malformed_json" ? { kind: "malformed_json" }
      : faultKind === "latency" ? { kind: "latency", medianMs: raw.medianMs !== undefined ? Math.max(1, Math.round(raw.medianMs)) : 1_500, sigma: raw.sigma ?? 0.35 }
      : { kind: "rate_limit_spike", multiplier: 4, retryAfterSec: 30 };
    const enabled = raw.enabled ?? true;

    if (raw.services !== undefined) {
      if (
        !Array.isArray(raw.services) ||
        raw.services.length === 0 ||
        !raw.services.every((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      ) {
        return { ok: false, reason: `invalid_chaos_services:${describeVal(raw.services)}` };
      }
      const services = Array.from(
        new Set(raw.services.map((entry) => (entry.trim() === "all" ? "*" : entry.trim()))),
      );
      const rules = services.map((svc) => ({ id: svc === "*" ? baseId : `${baseId}-${svc}`, service: svc, probability, fault, enabled }));
      return { ok: true, rules, fannedBaseId: baseId };
    }

    if (raw.service !== undefined && (typeof raw.service !== "string" || !raw.service.trim())) {
      return { ok: false, reason: `invalid_chaos_service:${describeVal(raw.service)}` };
    }
    const rawService = typeof raw.service === "string" ? raw.service.trim() : "*";
    return { ok: true, rules: [{ id: baseId, service: rawService === "all" ? "*" : rawService, probability, fault, enabled }] };
  }

  getMockTraffic(filter?: { service?: string; status?: number; limit?: number }): {
    entries: MockTrafficEntry[];
    stats: { total: number; byService: Record<string, number>; byStatus: Record<string, number> };
  } {
    if (!this.mockServer) {
      return { entries: [], stats: { total: 0, byService: {}, byStatus: {} } };
    }
    const entries = this.mockServer.traffic.query({
      service: filter?.service,
      status: filter?.status,
      limit: filter?.limit ?? 100,
    });
    return { entries, stats: summarizeMockTraffic(entries) };
  }

  async getMockServiceState(service: string): Promise<Record<string, unknown>> {
    const baseUrl = this.getMockBaseUrl();
    if (!baseUrl) return {};
    const res = await fetch(`${baseUrl}/_mock/state/${encodeURIComponent(service)}`);
    if (!res.ok) return {};
    return (await res.json()) as Record<string, unknown>;
  }

  async listSimTrajectories(limit = 50): Promise<{
    traces: TrajectoryManifestRow[];
    hotTail: TrajectorySpan[];
  }> {
    await this.simTrajectoryWriter?.flush().catch(() => undefined);
    const traces = await this.manifestStore.query({ appId: "marketing", limit });
    const hotTail = this.simTrajectoryWriter?.tailHot({ app: "marketing", limit }) ?? [];
    return { traces, hotTail };
  }

  async readSimTrace(traceId: string, decrypt: boolean): Promise<{
    manifest: TrajectoryManifestRow | null;
    spans: DecryptedTrajectorySpan[];
  }> {
    await this.simTrajectoryWriter?.flush().catch(() => undefined);
    const manifest = (await this.manifestStore.getByTraceId("marketing", traceId)) ?? null;
    const spans = this.simTrajectoryWriter
      ? await this.simTrajectoryWriter.readTrace("marketing", traceId, { decrypt })
      : [];
    return { manifest, spans };
  }

  async stop(): Promise<void> {
    this.stopPlayTimer();
    this.fannedChaosIds.clear();
    await this.commandQueue.catch(() => undefined);
    if (this.simTrajectoryWriter) {
      await this.simTrajectoryWriter.shutdown().catch(() => undefined);
      this.simTrajectoryWriter = null;
    }
    if (this.mockServer && this.ownsMockServer) {
      await this.mockServer.stop(true).catch(() => undefined);
    }
    this.mockServer = null;
    this.coordinator = null;
  }
}
