import { randomUUID } from "node:crypto";
import { engineJudgeAttemptAllowed, engineJudgeReserveMicros } from "../../core/src/generated/costLedger.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { isFrontierProvider, isFrontierReviewModel, LLMError, type Clock, type LLMErrorCode, type MemberId } from "@thenetwork/core";
import {
  cityDailyRequestCeiling, defaultShardsPerCity, holdCategoryForCall, holdCategoryForVerdict, judgeCallDeadlineMs,
  judgeCallDecision, judgeCallsPerRun, judgeClaimDecision, judgeLeaseMs, judgeMinLeadMs, judgmentRetained,
  maxCityRequestCeiling, minorRubricRequiresFrontierModel, reviewJudgmentRetentionMs, safetyHoldKillTripped,
  shardBudgetMicros, shardCanReserve, shardRequestQuota, type HoldCategory, type JudgeCall, type JudgeVerdict,
} from "../../core/src/generated/automatedReview.ts";
import { sha256, stableStringify } from "../../engine/src/hash.ts";
import {
  CANNOT_RUN_REASONS, CODE_FLAG_REASONS, FLAG_REASONS, JUDGE_VERDICTS, REVIEW_JUDGE_PROMPT_VERSION, SIM_REVIEW_JUDGE, SIMULATED_REASONS, UNDECIDED_REASONS,
  uncalledJudgment, type JudgeReasonCode, type JudgeVerdictName, type ReviewJudge, type ReviewJudgment, type ReviewPacket,
} from "../../engine/src/reviewJudge.ts";
import type { JudgeWork } from "../src/network.ts";
import type { AppId } from "../../platform/src/apps.ts";
import type { TeenAgeFacts } from "../../platform/src/accounts.ts";
import { dayOf, type CostLedger, type CostRow } from "./cost.ts";
import type { NetworkRuntime } from "./runtime.ts";

type Env = Record<string, string | undefined>;

export interface ReviewJudgeLimits {
  budgetMicros: number;
  requestLimit: number;
  budgetExplicit?: boolean;
  requestLimitExplicit?: boolean;
  cityBudgetMicros?: number;
  cityRequestLimit?: number;
  activeMau?: number;
  shardCount?: number;
}
interface EngineJudgeLimits { maxCostMicro: number; maxRequests: number }
type JudgeCostPurpose = "review_judge" | "engine_judge";

const MAX_CITY_BUDGET_SCALE = 50;
const MAX_SCALED_BUDGET_MICROS = 5_000_000_000;
const DEFAULT_CITY_REQUEST_CEILING = 400;
const MAX_SHARDS_PER_CITY = 64;

export const CAPACITY_HOLD_REASONS: ReadonlySet<string> = new Set<JudgeReasonCode>([
  "budget_reached",
  "request_limit_reached",
  "deadline_too_close",
  "no_provider",
]);

function toSpecVerdict(verdict: JudgeVerdictName): JudgeVerdict {
  if (verdict === "approve") return "JudgeApproves";
  if (verdict === "flag") return "JudgeFlags";
  if (verdict === "undecided") return "JudgeUndecided";
  return "JudgeCannotRun";
}

/**
 * Classify a review judgment or held reason into `NoHold`, `SafetyHold`, or `CapacityHold`
 * using the generated `spec/automatedReview.md` rules.
 */
export function classifyReviewHoldCategory(
  verdict: JudgeVerdictName | null | undefined,
  reason: string | null | undefined,
): HoldCategory {
  if (!verdict) {
    if (!reason) return "NoHold";
    return CAPACITY_HOLD_REASONS.has(reason) ? "CapacityHold" : "SafetyHold";
  }
  return holdCategoryForVerdict(toSpecVerdict(verdict), Boolean(reason && CAPACITY_HOLD_REASONS.has(reason)));
}

export function cityIdFromNetworkId(networkId: string): string {
  const parts = networkId.split(":");
  const raw = parts.length > 1 ? parts.slice(1).join(":") : networkId;
  return raw.trim().toLowerCase() || "global";
}

/** Deterministic shard id in `[0, shardCount)` using sha256 (never `Math.random()`). */
export function pickReviewJudgeShard(oppId: string, revision: number, shardCount = defaultShardsPerCity): number {
  const safeShards = Math.max(1, Math.min(MAX_SHARDS_PER_CITY, Math.floor(shardCount)));
  if (safeShards === 1) return 0;
  const hex = sha256(`${oppId}:${revision}`).slice(0, 8);
  return parseInt(hex, 16) % safeShards;
}

export function effectiveReviewShardCount(
  requestLimit: number,
  budgetMicros: number,
  reservePerCall: number,
  requestedShards = defaultShardsPerCity,
): number {
  const safeRequested = Math.max(1, Math.min(MAX_SHARDS_PER_CITY, Math.floor(requestedShards)));
  const maxByReqs = Math.max(1, Math.floor(requestLimit));
  const maxByBudget = Math.max(1, Math.floor(budgetMicros / Math.max(1, reservePerCall)));
  return Math.max(1, Math.min(safeRequested, maxByReqs, maxByBudget));
}

export interface ShardReservationInput {
  appId: AppId;
  cityId: string;
  bucketDate: string;
  oppId: string;
  revision: number;
  cityRequestLimit: number;
  cityBudgetMicros: number;
  reserveMicros: number;
  nowMs: number;
  shardCount?: number;
}

export interface ShardReservationResult {
  reserved: boolean;
  shardId: number;
  requestsUsed: number;
  spentMicros: number;
  holdCategory: HoldCategory;
  reason?: "budget_reached" | "request_limit_reached";
}

/**
 * Horizontally sharded atomic reservation against `network.review_judge_shard_buckets`
 * keyed by `(app_id, city_id, bucket_date, shard_id)`. Uses single-statement tuple-level
 * upsert with zero coarse per-app `pg_advisory_xact_lock`.
 */
export async function reserveReviewJudgeShard(
  tx: SQL,
  input: ShardReservationInput,
): Promise<ShardReservationResult> {
  const safeReserve = Math.trunc(input.reserveMicros);
  const shardCount = effectiveReviewShardCount(
    input.cityRequestLimit,
    input.cityBudgetMicros,
    safeReserve,
    input.shardCount ?? defaultShardsPerCity,
  );
  const perShardReqCap = shardRequestQuota(input.cityRequestLimit, shardCount);
  const perShardBudgetCap = shardBudgetMicros(input.cityBudgetMicros, shardCount);
  const primaryShard = pickReviewJudgeShard(input.oppId, input.revision, shardCount);
  const canOpenShard = shardCanReserve(0, perShardReqCap, 0, safeReserve, perShardBudgetCap);
  const probeCount = canOpenShard ? Math.min(shardCount, 4) : 0;
  const nowDate = new Date(input.nowMs);

  let lastShardId = primaryShard;
  let lastReqs = 0;
  let lastMicros = 0;

  for (let offset = 0; offset < probeCount; offset += 1) {
    const shardId = (primaryShard + offset) % shardCount;
    lastShardId = shardId;
    const rows = await tx<{ shard_id: number; requests_used: number; spent_micros: string }[]>`
      insert into network.review_judge_shard_buckets (app_id, city_id, bucket_date, shard_id, requests_used, spent_micros, updated_at)
      values (${input.appId}, ${input.cityId}, ${input.bucketDate}::date, ${shardId}, 1, ${safeReserve}, ${nowDate})
      on conflict (app_id, city_id, bucket_date, shard_id) do update
        set requests_used = network.review_judge_shard_buckets.requests_used + 1,
            spent_micros = network.review_judge_shard_buckets.spent_micros + ${safeReserve},
            updated_at = ${nowDate}
        where network.review_judge_shard_buckets.requests_used < ${perShardReqCap}
          and network.review_judge_shard_buckets.spent_micros + ${safeReserve} <= ${perShardBudgetCap}
      returning shard_id, requests_used, spent_micros::text as spent_micros`;
    if (rows.length) {
      const hit = rows[0]!;
      return {
        reserved: true,
        shardId: Number(hit.shard_id),
        requestsUsed: Number(hit.requests_used),
        spentMicros: Number(hit.spent_micros),
        holdCategory: "NoHold",
      };
    }
    const [cur] = await tx<{ requests_used: number; spent_micros: string }[]>`
      select requests_used, spent_micros::text as spent_micros
      from network.review_judge_shard_buckets
      where app_id = ${input.appId} and city_id = ${input.cityId}
        and bucket_date = ${input.bucketDate}::date and shard_id = ${shardId}`;
    lastReqs = Number(cur?.requests_used ?? perShardReqCap);
    lastMicros = Number(cur?.spent_micros ?? perShardBudgetCap);
  }

  const budgetFull = safeReserve <= 0 || lastMicros + safeReserve > perShardBudgetCap;
  return {
    reserved: false,
    shardId: lastShardId,
    requestsUsed: lastReqs,
    spentMicros: lastMicros,
    holdCategory: holdCategoryForCall(budgetFull ? "BudgetReached" : "RequestLimitReached"),
    reason: budgetFull ? "budget_reached" : "request_limit_reached",
  };
}

export async function reconcileReviewJudgeShardSpend(
  tx: SQL,
  input: {
    appId: AppId;
    cityId: string;
    bucketDate: string;
    shardId: number;
    reservedMicros: number;
    actualMicros: number;
    nowMs: number;
  },
): Promise<void> {
  const delta = Math.trunc(input.actualMicros) - Math.trunc(input.reservedMicros);
  if (delta === 0) return;
  await tx`
    update network.review_judge_shard_buckets
    set spent_micros = greatest(0, spent_micros + ${delta}),
        updated_at = ${new Date(input.nowMs)}
    where app_id = ${input.appId} and city_id = ${input.cityId}
      and bucket_date = ${input.bucketDate}::date and shard_id = ${input.shardId}`;
}

export async function queryReviewJudgeShardUsage(
  sql: SQL,
  appId: AppId,
  cityId: string,
  bucketDate: string,
): Promise<{ requestsUsed: number; spentMicros: number; activeShards: number }> {
  const [row] = await sql<{ reqs: number; micros: string; shards: number }[]>`
    select coalesce(sum(requests_used), 0)::int as reqs,
           coalesce(sum(spent_micros), 0)::text as micros,
           count(*)::int as shards
    from network.review_judge_shard_buckets
    where app_id = ${appId} and city_id = ${cityId} and bucket_date = ${bucketDate}::date`;
  return {
    requestsUsed: Number(row?.reqs ?? 0),
    spentMicros: Number(row?.micros ?? 0),
    activeShards: Number(row?.shards ?? 0),
  };
}

/**
 * Immutable frontier-model safety lock for minor-safety review judgments:
 * delegates to generated `minorRubricRequiresFrontierModel` from `spec/automatedReview.md`.
 * A `rubric === "minor"` packet can NEVER be judged by a self-hosted provider or non-frontier model.
 * Simulated stand-in judges (`SIM_REVIEW_JUDGE`) are only permitted in test/sim harnesses.
 */
export function isMinorRubricJudgeAllowed(
  rubric: ReviewPacket["rubric"],
  meta: { reviewer?: string; model?: string | null; provider?: string | null },
): boolean {
  if (rubric !== "minor") return true;
  if (meta.reviewer === SIM_REVIEW_JUDGE && !meta.provider) {
    const simOk = meta.model === undefined || meta.model === null || meta.model === "scripted" || meta.model === "simulated" || isFrontierReviewModel(meta.model);
    return minorRubricRequiresFrontierModel(true, simOk ? "FrontierModel" : "NonFrontierModel", simOk);
  }
  const providerIsFrontier = meta.provider ? isFrontierProvider(meta.provider) : true;
  const modelTier = isFrontierReviewModel(meta.model) ? "FrontierModel" : "NonFrontierModel";
  return minorRubricRequiresFrontierModel(true, modelTier, providerIsFrontier);
}

function hasEnvValue(env: Env, name: string): boolean {
  const raw = env[name];
  return raw !== undefined && raw.trim() !== "";
}

function positiveUsd(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  const n = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of US dollars (got ${JSON.stringify(raw)})`);
  return n;
}

function positiveMicros(env: Env, name: string, fallback: number): number {
  const micros = Math.round(positiveUsd(env, name, fallback) * 1e6);
  if (micros <= 0) throw new Error(`${name} must be at least 0.000001 US dollars (got ${JSON.stringify(env[name])})`);
  return micros;
}

function positiveCount(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  const n = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number (got ${JSON.stringify(raw)})`);
  return n;
}

export function reviewJudgeLimitsFromEnv(env: Env): ReviewJudgeLimits {
  const cityBudgetExplicit = hasEnvValue(env, "NETWORK_REVIEW_JUDGE_CITY_BUDGET_USD");
  const cityRequestLimitExplicit = hasEnvValue(env, "NETWORK_REVIEW_JUDGE_CITY_MAX_REQUESTS");
  const activeMauExplicit = hasEnvValue(env, "NETWORK_REVIEW_JUDGE_ACTIVE_MAU");
  const shardCountExplicit = hasEnvValue(env, "NETWORK_REVIEW_JUDGE_SHARDS");
  return {
    budgetMicros: positiveMicros(env, "NETWORK_REVIEW_JUDGE_BUDGET_USD", 5),
    requestLimit: positiveCount(env, "NETWORK_REVIEW_JUDGE_MAX_REQUESTS", DEFAULT_CITY_REQUEST_CEILING),
    budgetExplicit: hasEnvValue(env, "NETWORK_REVIEW_JUDGE_BUDGET_USD"),
    requestLimitExplicit: hasEnvValue(env, "NETWORK_REVIEW_JUDGE_MAX_REQUESTS"),
    ...(cityBudgetExplicit ? { cityBudgetMicros: positiveMicros(env, "NETWORK_REVIEW_JUDGE_CITY_BUDGET_USD", 5) } : {}),
    ...(cityRequestLimitExplicit ? { cityRequestLimit: positiveCount(env, "NETWORK_REVIEW_JUDGE_CITY_MAX_REQUESTS", DEFAULT_CITY_REQUEST_CEILING) } : {}),
    ...(activeMauExplicit ? { activeMau: positiveCount(env, "NETWORK_REVIEW_JUDGE_ACTIVE_MAU", 1) } : {}),
    ...(shardCountExplicit ? { shardCount: Math.min(MAX_SHARDS_PER_CITY, positiveCount(env, "NETWORK_REVIEW_JUDGE_SHARDS", defaultShardsPerCity)) } : {}),
  };
}

export function scaledReviewJudgeLimits(limits: ReviewJudgeLimits, activeCities: number, activeMauOverride?: number): {
  budgetMicros: number;
  requestLimit: number;
  cityRequestLimit: number;
  cityBudgetMicros: number;
  shardCount: number;
} {
  const cities = Math.max(1, Math.min(MAX_CITY_BUDGET_SCALE, Math.floor(activeCities)));
  const activeMau = Math.max(0, Math.floor(activeMauOverride ?? limits.activeMau ?? 0));
  const baseCityRequests = limits.cityRequestLimit ?? limits.requestLimit;
  const elasticCityRequests = activeMau > 0
    ? cityDailyRequestCeiling(activeMau, baseCityRequests)
    : baseCityRequests;
  const maxAppRequestCeiling = maxCityRequestCeiling * cities;
  const requestLimit = limits.requestLimitExplicit
    ? limits.requestLimit
    : Math.min(maxAppRequestCeiling, elasticCityRequests * cities);

  const perCityBudgetBase = limits.cityBudgetMicros ?? limits.budgetMicros;
  const budgetScaleFactor = baseCityRequests > 0 ? Math.max(1, Math.ceil(elasticCityRequests / baseCityRequests)) : 1;
  const elasticCityBudget = Math.min(MAX_SCALED_BUDGET_MICROS, perCityBudgetBase * budgetScaleFactor);
  const budgetMicros = limits.budgetExplicit
    ? limits.budgetMicros
    : Math.min(MAX_SCALED_BUDGET_MICROS, elasticCityBudget * cities);

  // Preserve explicit per-city caps without dividing them down by city count; when only an explicit
  // app-wide cap is set, avoid collapsing a busy city to requestLimit / cities while other cities sit idle.
  const cityRequestLimit = limits.cityRequestLimit !== undefined
    ? Math.max(1, Math.min(requestLimit, elasticCityRequests))
    : limits.requestLimitExplicit
      ? Math.max(1, requestLimit)
      : Math.max(1, Math.min(requestLimit, Math.max(elasticCityRequests, Math.ceil(requestLimit / cities))));
  const cityBudgetMicros = limits.cityBudgetMicros !== undefined
    ? Math.max(1, Math.min(budgetMicros, elasticCityBudget))
    : limits.budgetExplicit
      ? Math.max(1, budgetMicros)
      : Math.max(1, Math.min(budgetMicros, Math.max(elasticCityBudget, Math.ceil(budgetMicros / cities))));
  const reservePerCall = Math.max(1, Math.ceil(cityBudgetMicros / Math.max(1, cityRequestLimit)));
  const shardCount = effectiveReviewShardCount(
    cityRequestLimit,
    cityBudgetMicros,
    reservePerCall,
    limits.shardCount ?? defaultShardsPerCity,
  );
  return { budgetMicros, requestLimit, cityRequestLimit, cityBudgetMicros, shardCount };
}

export function engineJudgeLimitsFromEnv(env: Env): EngineJudgeLimits {
  return {
    maxCostMicro: positiveMicros(env, "NETWORK_ENGINE_JUDGE_BUDGET_USD", 2),
    maxRequests: positiveCount(env, "NETWORK_ENGINE_JUDGE_MAX_REQUESTS", 200),
  };
}

export async function llmUsageForDay(sql: SQL, app: AppId, day: string, purpose: JudgeCostPurpose): Promise<{ spentMicros: number; requests: number }> {
  const [row] = await sql<{ usd: number; requests: number }[]>`select coalesce(sum(cost_usd), 0)::float8 as usd,
      coalesce(count(*), 0)::int as requests from network.cost_ledger
    where app_id = ${app} and day = ${day} and kind = 'llm' and detail->>'purpose' = ${purpose}`;
  return { spentMicros: Math.round(Number(row?.usd ?? 0) * 1e6), requests: Number(row?.requests ?? 0) };
}

export function engineAttemptBudget(sql: SQL, clock: Clock, app: AppId, limits: EngineJudgeLimits) {
  return async (host: string) => {
    const id = randomUUID();
    const day = dayOf(clock.now());
    const { maxCostMicro, maxRequests } = limits;
    await sql.begin(async tx => {
      await boundReceiptTransaction(tx);
      await tx`select set_config('app.app_id', ${app}, true)`;
      await tx`select pg_advisory_xact_lock(hashtext(${`engine-judge-budget:${app}:${day}`}))`;
      const [usage] = await tx<{ micros: string; requests: number }[]>`
        select sum(micros)::text as micros, count(*)::int as requests from (
          select coalesce(charged_micros, reserved_micros) as micros from network.engine_judge_reservations
            where app_id=${app} and day=${day}
          union all
          select round(cost_usd*1000000) from network.cost_ledger
            where app_id=${app} and day=${day} and kind='llm' and detail->>'purpose'='engine_judge'
              and detail->>'reservationId' is null
        ) as attempts`;
      if (dayOf(clock.now()) !== day) throw new LLMError("budget", "Engine judge UTC day changed during admission", { host });
      if (!usage || !engineJudgeAttemptAllowed(Number(usage.micros ?? 0), usage.requests, maxCostMicro, maxRequests)) {
        throw new LLMError("budget", "Engine judge daily limit reached", { host });
      }
      await tx`insert into network.engine_judge_reservations(app_id, day, id, reserved_micros)
        values (${app},${day},${id},${engineJudgeReserveMicros(maxCostMicro, maxRequests)})`;
    });
    return {
      id,
      async charge(micros: number) {
        await sql.begin(async tx => {
          await boundReceiptTransaction(tx);
          await tx`select set_config('app.app_id', ${app}, true)`;
          await tx`update network.engine_judge_reservations set charged_micros=${Math.ceil(micros)}
            where app_id=${app} and day=${day} and id=${id} and charged_micros is null`;
        });
      },
    };
  };
}

function lockReviewSpend(tx: SQL, app: AppId, day: string) {
  return tx`select pg_advisory_xact_lock(hashtext(${`review-judge-budget:${app}:${day}`}))`;
}

function boundReceiptTransaction(tx: SQL) {
  return tx`select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '15s', true)`;
}

async function reviewSpentMicros(tx: SQL, app: AppId, day: string): Promise<number> {
  const [usage] = await tx<{ micros: string }[]>`select round(
    coalesce((select sum(cost_usd) * 1000000 from network.cost_ledger
      where app_id = ${app} and day = ${day} and kind = 'llm' and detail->>'purpose' = 'review_judge'), 0)
    + coalesce((select sum(micros) from network.review_judge_reservations where app_id = ${app} and day = ${day}), 0)) as micros`;
  return Number(usage?.micros ?? 0);
}

const KNOWN_REASONS: ReadonlySet<string> = new Set<JudgeReasonCode>(["none", ...FLAG_REASONS, ...CODE_FLAG_REASONS, ...UNDECIDED_REASONS, ...CANNOT_RUN_REASONS, ...SIMULATED_REASONS]);
const isJudgeReason = (v: unknown): v is JudgeReasonCode => typeof v === "string" && KNOWN_REASONS.has(v);
const isJudgeVerdict = (v: unknown): v is JudgeVerdictName => typeof v === "string" && (JUDGE_VERDICTS as readonly string[]).includes(v);
const isRubric = (v: unknown): v is ReviewPacket["rubric"] => v === "adult" || v === "minor";

const ERROR_OUTCOME = {
  budget: { verdict: "cannot_run", reason: "budget_reached" },
  timeout: { verdict: "cannot_run", reason: "timeout" },
  deadline: { verdict: "cannot_run", reason: "timeout" },
  bad_response: { verdict: "undecided", reason: "unparseable" },
  truncated: { verdict: "undecided", reason: "unparseable" },
  no_json: { verdict: "undecided", reason: "unparseable" },
  http: { verdict: "cannot_run", reason: "model_error" },
  network: { verdict: "cannot_run", reason: "model_error" },
  aborted: { verdict: "cannot_run", reason: "model_error" },
} as const satisfies Record<LLMErrorCode, { verdict: JudgeVerdictName; reason: JudgeReasonCode }>;

interface FrontierLockBlockAudit {
  attemptedProvider: string;
  attemptedModel: string;
  phase: "pre_call" | "post_reply";
}

interface Decided {
  verdict: JudgeVerdictName;
  reason: JudgeReasonCode;
  explanation: string | null;
  model: string | null;
  promptVersion: string;
  reviewer: string;
  frontierLockBlocked?: FrontierLockBlockAudit;
}
interface Item { work: JudgeWork; packet: ReviewPacket }
interface Reservation { id: string; day: string; cityId: string; shardId: number; reservedMicros: number }
interface Claimed extends Item { claims: number; reservation: Reservation }
interface StoredRow { opportunity_id: string; revision: number; packet_hash: string; base_packet_hash: string; rubric: string; verdict: string; reason: string; reviewer: string }

export interface ReviewHoldTelemetry {
  approved: number;
  safetyHolds: number;
  capacityHolds: number;
  minorFrontierLockBlocks: number;
  totalJudged: number;
  safetyEscalationRateBps: number;
  safetyKillTripped: boolean;
}

interface ReviewJudgeWorkerOptions {
  clock: Clock;
  cost: CostLedger;
  judgeFor: (app: AppId) => ReviewJudge | undefined;
  minorJudgeFor?: (app: AppId) => ReviewJudge | undefined;
  teenFacts: (rt: NetworkRuntime, memberId: MemberId) => Promise<TeenAgeFacts>;
  limits: ReviewJudgeLimits;
  log: (line: string) => void;
  activeCitiesFor?: (app: AppId) => number;
  activeMauFor?: (app: AppId, cityId: string) => number;
}

export class ReviewJudgeWorker {
  private readonly transferring = new Set<AppId>();
  private readonly waitingReceipts = new Map<string, { app: AppId; reservation: Reservation; receipts: readonly CostRow[] }>();
  private approvedCount = 0;
  private safetyHoldCount = 0;
  private capacityHoldCount = 0;
  private minorFrontierLockBlocks = 0;

  constructor(private readonly o: ReviewJudgeWorkerOptions) {}

  getHoldTelemetry(): ReviewHoldTelemetry {
    const totalJudged = this.approvedCount + this.safetyHoldCount + this.capacityHoldCount;
    const safetyEscalationRateBps = totalJudged > 0
      ? Math.round((this.safetyHoldCount * 10_000) / totalJudged)
      : 0;
    return {
      approved: this.approvedCount,
      safetyHolds: this.safetyHoldCount,
      capacityHolds: this.capacityHoldCount,
      minorFrontierLockBlocks: this.minorFrontierLockBlocks,
      totalJudged,
      safetyEscalationRateBps,
      safetyKillTripped: safetyHoldKillTripped(this.safetyHoldCount, totalJudged),
    };
  }

  private recordHoldMetric(verdict: JudgeVerdictName, reason: JudgeReasonCode, frontierBlocked = false): void {
    if (frontierBlocked) this.minorFrontierLockBlocks += 1;
    const category = classifyReviewHoldCategory(verdict, reason);
    if (category === "NoHold") this.approvedCount += 1;
    else if (category === "CapacityHold") this.capacityHoldCount += 1;
    else this.safetyHoldCount += 1;
  }

  async run(rt: NetworkRuntime, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    for (const [id, waiting] of this.waitingReceipts) {
      if (waiting.app !== rt.app.id) continue;
      await this.recordReceipts(rt, waiting.reservation, waiting.receipts);
      this.waitingReceipts.delete(id);
    }
    const now = this.o.clock.now();
    const { work, close, openCaseMembers } = await rt.readState(n => ({
      ...n.judgePackets(now),
      openCaseMembers: n.safetyCases().filter(c => c.status !== "closed").map(c => c.memberId),
    }));
    if (close.length) await rt.unitOfWork(n => n.closeUnjudgeable(close));
    const batch = work.slice(0, judgeCallsPerRun);
    const items = await Promise.all(batch.map(w => this.enrich(rt, w)));
    for (const judgment of await this.decisions(rt, items, signal)) {
      await rt.reviewUnitOfWork(n => n.recordJudgment(judgment),
        judgment.verdict === "approve" ? { kind: "review", opportunityId: judgment.oppId } : undefined);
    }
    await this.purge(rt, now, new Set(openCaseMembers));
  }

  async externalDecision(rt: NetworkRuntime, work: JudgeWork, signal: AbortSignal): Promise<ReviewJudgment | undefined> {
    if (signal.aborted || work.packet.rubric !== "adult" || !["external_sourcing", "external_event"].includes(work.packet.origin)) return;
    const [judgment] = await this.decisions(rt, [await this.enrich(rt, work)], signal);
    return judgment;
  }

  private async decisions(rt: NetworkRuntime, items: readonly Item[], signal: AbortSignal): Promise<ReviewJudgment[]> {
    const judge = this.o.judgeFor(rt.app.id);
    const minorJudge = this.o.minorJudgeFor?.(rt.app.id) ?? judge;
    const reviewer = rt.net.judgeReviewer;
    if (items.length) {
      const cityId = cityIdFromNetworkId(rt.id);
      const activeCities = Math.max(1, this.o.activeCitiesFor ? this.o.activeCitiesFor(rt.app.id) : 1);
      const activeMau = this.o.activeMauFor ? this.o.activeMauFor(rt.app.id, cityId) : undefined;
      const limits = scaledReviewJudgeLimits(this.o.limits, activeCities, activeMau);
      const reservePerCall = Math.max(1, Math.ceil(limits.budgetMicros / Math.max(1, limits.requestLimit)));
      const calls: Claimed[] = [];
      for (const item of items) {
        if (calls.length >= judgeCallsPerRun) break;
        const isMinor = item.packet.rubric === "minor" || item.packet.ageFacts.rosterHasMinor;
        const activeJudge = isMinor ? minorJudge : judge;
        const claimed = await rt.scoped(tx => this.claim(tx, rt, item, activeJudge !== undefined, limits, activeCities, reservePerCall, reviewer));
        if (claimed) calls.push(claimed);
      }
      if (calls.length) {
        await Promise.all(calls.map(c => {
          const isMinor = c.packet.rubric === "minor" || c.packet.ageFacts.rosterHasMinor;
          const activeJudge = isMinor ? minorJudge : judge;
          return activeJudge ? this.callAndStore(rt, activeJudge, c, signal) : Promise.resolve();
        }));
      }
    }
    this.transferReceipts(rt);
    return signal.aborted || !items.length ? [] : this.storedDecisions(rt, items);
  }

  private async enrich(rt: NetworkRuntime, work: JudgeWork): Promise<Item> {
    const roster = await Promise.all(work.packet.roster.map(async m => {
      const memberId = work.members[m.ref];
      if (!m.teen || memberId === undefined) return m;
      return { ...m, teen: { ...m.teen, ...await this.o.teenFacts(rt, memberId) } };
    }));
    const enriched = { ...work.packet, roster };
    return { work, packet: { ...enriched, packetHash: sha256(stableStringify({ ...enriched, packetHash: undefined })) } };
  }

  private async claim(
    tx: SQL,
    rt: NetworkRuntime,
    item: Item,
    providerReady: boolean,
    limits: { budgetMicros: number; requestLimit: number; cityRequestLimit: number; cityBudgetMicros: number; shardCount: number },
    activeCities: number,
    reservePerCall: number,
    reviewer: string,
  ): Promise<Claimed | undefined> {
    const { packet } = item;
    const [row] = await tx<{ status: string; claims: number; lease_until: Date; reason: string | null }[]>`select status, claims, lease_until, reason from network.review_judgments
      where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId} and revision = ${packet.revision} and packet_hash = ${packet.packetHash}
      for update`;
    const staleBudgetRow = row?.status === "decided" && row.reason === "budget_reached" && row.claims === 0;
    const effectiveRow = staleBudgetRow ? undefined : row;
    const claims = effectiveRow?.claims ?? 0;
    const readAt = this.o.clock.now();
    const claim = judgeClaimDecision(effectiveRow !== undefined, effectiveRow?.status === "decided", claims, effectiveRow !== undefined && new Date(effectiveRow.lease_until).getTime() <= readAt);
    if (claim === "UseStored" || claim === "WaitForLease") return undefined;
    if (claim === "ClaimsSpent") {
      await this.writeDecided(tx, rt, packet, claims, { verdict: "cannot_run", reason: "interrupted", explanation: null, model: null, promptVersion: REVIEW_JUDGE_PROMPT_VERSION, reviewer }, readAt);
      return undefined;
    }
    const day = dayOf(readAt);
    const cityId = cityIdFromNetworkId(rt.id);
    const now = this.o.clock.now();
    if (dayOf(now) !== day) return undefined;
    const spentMicros = await reviewSpentMicros(tx, rt.app.id, day);
    const [counter] = await tx<{ n: number }[]>`select n from network.review_judge_requests where app_id = ${rt.app.id} and day = ${day}`;
    const cityUsed = activeCities > 1
      ? ((await tx<{ n: number }[]>`select count(*)::int as n from network.review_judgments
          where app_id = ${rt.app.id} and network_id = ${rt.id} and claimed_at >= ${new Date(`${day}T00:00:00.000Z`)} and claims > 0`)[0]?.n ?? 0)
      : 0;
    const requestsUsed = activeCities > 1 && cityUsed >= limits.cityRequestLimit ? limits.requestLimit : (counter?.n ?? 0);
    const decide = (used: number) => judgeCallDecision(item.work.packetClean, item.work.priorFlag, providerReady, spentMicros, limits.budgetMicros,
      used, limits.requestLimit, packet.deadline - now);
    const uncalled = (call: Exclude<JudgeCall, "CallJudge">): Decided => {
      const j = uncalledJudgment(packet, call, reviewer);
      return { verdict: j.verdict, reason: j.reason, explanation: null, model: null, promptVersion: REVIEW_JUDGE_PROMPT_VERSION, reviewer };
    };
    const call = decide(requestsUsed);
    if (call !== "CallJudge") {
      if (call === "BudgetReached") {
        // Never permanently mark (oppId, revision, packetHash) as 'decided' on daily budget exhaustion
        // while time remains before the deadline: allow re-judgment after a budget raise or UTC rollover.
        if (packet.deadline - now < judgeMinLeadMs) {
          if (staleBudgetRow) {
            await tx`delete from network.review_judgments
              where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId}
                and revision = ${packet.revision} and packet_hash = ${packet.packetHash}`;
          }
          if (claim === "ClaimFirst") await this.insertDecided(tx, rt, item, uncalled("DeadlineTooClose"), now);
          else await this.writeDecided(tx, rt, packet, claims, uncalled("DeadlineTooClose"), now);
        } else if (staleBudgetRow) {
          await tx`delete from network.review_judgments
            where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId}
              and revision = ${packet.revision} and packet_hash = ${packet.packetHash}`;
        } else if (claim === "ClaimAgain") {
          await tx`delete from network.review_judgments
            where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId}
              and revision = ${packet.revision} and packet_hash = ${packet.packetHash}
              and status = 'running' and claims = ${claims}`;
        }
        return undefined;
      }
      if (staleBudgetRow) {
        await tx`delete from network.review_judgments
          where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId}
            and revision = ${packet.revision} and packet_hash = ${packet.packetHash}`;
      }
      if (claim === "ClaimFirst") await this.insertDecided(tx, rt, item, uncalled(call), now);
      else await this.writeDecided(tx, rt, packet, claims, uncalled(call), now);
      return undefined;
    }
    if (staleBudgetRow) {
      await tx`delete from network.review_judgments
        where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId}
          and revision = ${packet.revision} and packet_hash = ${packet.packetHash}`;
    }
    const shard = await reserveReviewJudgeShard(tx, {
      appId: rt.app.id,
      cityId,
      bucketDate: day,
      oppId: packet.oppId,
      revision: packet.revision,
      cityRequestLimit: limits.cityRequestLimit,
      cityBudgetMicros: limits.cityBudgetMicros,
      reserveMicros: reservePerCall,
      nowMs: now,
      shardCount: limits.shardCount,
    });
    if (!shard.reserved) {
      if (shard.reason === "budget_reached" && packet.deadline - now >= judgeMinLeadMs) {
        return undefined;
      }
      const capCall: Exclude<JudgeCall, "CallJudge"> = shard.reason === "budget_reached" ? "DeadlineTooClose" : "RequestLimitReached";
      if (claim === "ClaimFirst") await this.insertDecided(tx, rt, item, uncalled(capCall), now);
      else await this.writeDecided(tx, rt, packet, claims, uncalled(capCall), now);
      return undefined;
    }
    if (dayOf(this.o.clock.now()) !== day) {
      await tx`
        update network.review_judge_shard_buckets
        set requests_used = greatest(0, requests_used - 1),
            spent_micros = greatest(0, spent_micros - ${reservePerCall}),
            updated_at = ${new Date(this.o.clock.now())}
        where app_id = ${rt.app.id} and city_id = ${cityId}
          and bucket_date = ${day}::date and shard_id = ${shard.shardId}`;
      return undefined;
    }
    const leaseUntil = new Date(now + judgeLeaseMs);
    const taken = claim === "ClaimFirst"
      ? await tx`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, prompt_version)
        values (${rt.app.id}, ${rt.id}, ${packet.oppId}, ${packet.revision}, ${packet.packetHash}, ${packet.basePacketHash}, ${packet}::jsonb,
          ${tx.array(Object.values(item.work.members), "TEXT")}, ${packet.rubric}, 'running', 1, ${new Date(now)}, ${leaseUntil}, ${REVIEW_JUDGE_PROMPT_VERSION})
        on conflict do nothing returning 1 as taken`
      : await tx`update network.review_judgments set claims = claims + 1, lease_until = ${leaseUntil}
        where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId} and revision = ${packet.revision}
          and packet_hash = ${packet.packetHash} and status = 'running' and claims = ${claims}
        returning 1 as taken`;
    if (!taken.length) {
      await reconcileReviewJudgeShardSpend(tx, {
        appId: rt.app.id, cityId, bucketDate: day, shardId: shard.shardId,
        reservedMicros: reservePerCall, actualMicros: 0, nowMs: now,
      });
      return undefined;
    }
    const slot = await tx`insert into network.review_judge_requests (app_id, day, n) values (${rt.app.id}, ${day}, 1)
      on conflict (app_id, day) do update set n = network.review_judge_requests.n + 1 where network.review_judge_requests.n < ${limits.requestLimit}
      returning n`;
    if (!slot.length) {
      await reconcileReviewJudgeShardSpend(tx, {
        appId: rt.app.id, cityId, bucketDate: day, shardId: shard.shardId,
        reservedMicros: reservePerCall, actualMicros: 0, nowMs: now,
      });
      const full = decide(limits.requestLimit);
      if (full !== "CallJudge") await this.writeDecided(tx, rt, packet, claims + 1, uncalled(full), now);
      return undefined;
    }
    const reservation: Reservation = { id: randomUUID(), day, cityId, shardId: shard.shardId, reservedMicros: reservePerCall };
    await tx`insert into network.review_judge_reservations (app_id, day, id, micros)
      values (${rt.app.id}, ${day}, ${reservation.id}, ${reservePerCall})`;
    return { ...item, claims: claims + 1, reservation };
  }

  private async callAndStore(rt: NetworkRuntime, judge: ReviewJudge, c: Claimed, signal: AbortSignal): Promise<void> {
    const { result: decided, receipts } = await this.o.cost.captureReviewCharges(() => this.call(judge, c.packet, signal));
    if (decided || receipts.length) {
      try { await this.recordReceipts(rt, c.reservation, receipts); }
      catch (e) {
        this.waitingReceipts.set(c.reservation.id, { app: rt.app.id, reservation: c.reservation, receipts });
        this.o.log(`[review-judge] recording charges waits for the next tick (${rt.app.id}): ${(e as Error).message}`);
      }
    }
    if (!decided) return;
    if (decided.reason === "budget_reached" && c.packet.deadline - this.o.clock.now() >= judgeMinLeadMs) {
      try {
        await rt.scoped(tx => tx`delete from network.review_judgments
          where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${c.packet.oppId}
            and revision = ${c.packet.revision} and packet_hash = ${c.packet.packetHash}
            and status = 'running' and claims = ${c.claims}`);
      } catch (e) {
        this.o.log(`[review-judge] ${c.packet.app} ${c.packet.oppId} r${c.packet.revision}: budget release failed (${e instanceof Error ? e.message : String(e)})`);
      }
      return;
    }
    try {
      await rt.scoped(tx => this.writeDecided(tx, rt, c.packet, c.claims, decided, this.o.clock.now()));
    } catch (e) {
      this.o.log(`[review-judge] ${c.packet.app} ${c.packet.oppId} r${c.packet.revision}: the judgment was not stored (${e instanceof Error ? e.message : String(e)}); the lease stays`);
    }
  }

  private async recordReceipts(rt: NetworkRuntime, reservation: Reservation, receipts: readonly CostRow[]): Promise<void> {
    const byDay = new Map<string, CostRow[]>();
    let actualTotalMicros = 0;
    for (const receipt of receipts) {
      if (receipt.app !== rt.app.id) throw new Error("Review charge belongs to a different app");
      actualTotalMicros += Math.round(receipt.costUsd * 1_000_000);
      const group = byDay.get(receipt.day) ?? [];
      group.push(receipt);
      byDay.set(receipt.day, group);
    }
    await rt.scoped(async tx => {
      await boundReceiptTransaction(tx);
      const estimate = await tx`delete from network.review_judge_reservations where app_id = ${rt.app.id}
        and id = ${reservation.id} and day = ${reservation.day} and receipts is null returning id`;
      if (!estimate.length) return;
      await reconcileReviewJudgeShardSpend(tx, {
        appId: rt.app.id,
        cityId: reservation.cityId,
        bucketDate: reservation.day,
        shardId: reservation.shardId,
        reservedMicros: reservation.reservedMicros,
        actualMicros: actualTotalMicros,
        nowMs: this.o.clock.now(),
      });
      for (const [day, rows] of byDay) {
        await tx`insert into network.review_judge_reservations (app_id, day, id, micros, receipts)
          select ${rt.app.id}, ${day}, ${reservation.id}, sum((receipt->>'costUsd')::numeric) * 1000000, ${rows}::jsonb
          from jsonb_array_elements(${rows}::jsonb) as receipt`;
      }
    });
  }

  private transferReceipts(rt: NetworkRuntime): void {
    const app = rt.app.id;
    if (this.transferring.has(app)) return;
    this.transferring.add(app);
    void rt.scoped(async tx => {
      await boundReceiptTransaction(tx);
      const batch = await tx<{ id: string; day: string }[]>`select id, day::text as day from network.review_judge_reservations
        where app_id = ${app} and receipts is not null order by day, id
        limit ${judgeCallsPerRun * MAX_CITY_BUDGET_SCALE} for update skip locked`;
      if (!batch.length) return;
      await tx`with ready as materialized (
          select r.app_id, r.day, r.id, r.receipts from network.review_judge_reservations r
          join jsonb_to_recordset(${batch}::jsonb) as selected(id uuid, day date) using(id, day)
          where r.app_id = ${app}
        ), posted as (
          insert into network.cost_ledger (id, app_id, day, at, kind, provider, quantity, unit_cost_usd, cost_usd, estimated, detail)
          select receipt.id, ready.app_id, ready.day, to_timestamp(receipt.at / 1000.0), receipt.kind, receipt.provider,
            receipt.quantity, receipt."unitCostUsd", receipt."costUsd", receipt.estimated, receipt.detail
          from ready cross join lateral jsonb_to_recordset(ready.receipts) as receipt(
            id text, at bigint, kind text, provider text, quantity numeric,
            "unitCostUsd" numeric, "costUsd" numeric, estimated boolean, detail jsonb)
          on conflict (id) do nothing
        )
        delete from network.review_judge_reservations as r using ready
        where r.app_id = ready.app_id and r.day = ready.day and r.id = ready.id`;
    })
      .catch(e => this.o.log(`[review-judge] the charge transfer waits for the next tick (${app}): ${(e as Error).message}`))
      .finally(() => this.transferring.delete(app));
  }

  private async call(judge: ReviewJudge, packet: ReviewPacket, signal: AbortSignal): Promise<Decided | undefined> {
    const isMinorRoster = packet.rubric === "minor" || packet.ageFacts.rosterHasMinor;
    if (isMinorRoster && (judge.model !== undefined || judge.provider !== undefined)) {
      if (!isMinorRubricJudgeAllowed("minor", { reviewer: judge.reviewer, model: judge.model, provider: judge.provider })) {
        const attemptedProvider = judge.provider ?? "unknown";
        const attemptedModel = judge.model ?? "unknown";
        this.o.log(`[review-judge] ${packet.app} ${packet.oppId} r${packet.revision}: refused non-frontier judge (${attemptedProvider}/${attemptedModel}) for minor rubric`);
        return {
          verdict: "cannot_run",
          reason: "model_error",
          explanation: null,
          model: null,
          promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
          reviewer: judge.reviewer,
          frontierLockBlocked: { attemptedProvider, attemptedModel, phase: "pre_call" },
        };
      }
    }
    try {
      const reply = await judge.judge(packet, { signal, deadlineMs: judgeCallDeadlineMs });
      if (isMinorRoster && !isMinorRubricJudgeAllowed("minor", { reviewer: judge.reviewer, model: reply.model, provider: judge.provider })) {
        const attemptedProvider = judge.provider ?? "unknown";
        const attemptedModel = reply.model ?? "unknown";
        this.o.log(`[review-judge] ${packet.app} ${packet.oppId} r${packet.revision}: rejected non-frontier reply model (${attemptedModel}) for minor rubric`);
        return {
          verdict: "cannot_run",
          reason: "model_error",
          explanation: null,
          model: null,
          promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
          reviewer: judge.reviewer,
          frontierLockBlocked: { attemptedProvider, attemptedModel, phase: "post_reply" },
        };
      }
      return { verdict: reply.verdict, reason: reply.reason, explanation: reply.explanation, model: reply.model, promptVersion: reply.promptVersion, reviewer: judge.reviewer };
    } catch (e) {
      if (signal.aborted) return undefined;
      const outcome = e instanceof LLMError ? ERROR_OUTCOME[e.code] : ERROR_OUTCOME.network;
      const detail = e instanceof LLMError ? e.code : e instanceof Error ? e.name : "unknown";
      this.o.log(`[review-judge] ${packet.app} ${packet.oppId} r${packet.revision}: ${outcome.verdict} (${outcome.reason}, ${detail})`);
      return { verdict: outcome.verdict, reason: outcome.reason, explanation: null, model: null, promptVersion: REVIEW_JUDGE_PROMPT_VERSION, reviewer: judge.reviewer };
    }
  }

  private async insertDecided(tx: SQL, rt: NetworkRuntime, item: Item, d: Decided, now: number): Promise<void> {
    const { packet } = item;
    const at = new Date(now);
    const written = await tx`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
        status, claims, claimed_at, lease_until, verdict, reason, explanation, model, prompt_version, decided_at, reviewer)
      values (${rt.app.id}, ${rt.id}, ${packet.oppId}, ${packet.revision}, ${packet.packetHash}, ${packet.basePacketHash}, ${packet}::jsonb,
        ${tx.array(Object.values(item.work.members), "TEXT")}, ${packet.rubric}, 'decided', 0, ${at}, ${at}, ${d.verdict}, ${d.reason}, ${d.explanation}, ${d.model},
        ${d.promptVersion}, ${at}, ${d.reviewer})
      on conflict do nothing returning 1 as written`;
    if (written.length) {
      this.recordHoldMetric(d.verdict, d.reason, Boolean(d.frontierLockBlocked));
      await this.auditJudgment(tx, rt, packet, d, now);
    }
  }

  private async writeDecided(tx: SQL, rt: NetworkRuntime, packet: ReviewPacket, claims: number, d: Decided, now: number): Promise<void> {
    const written = await tx`update network.review_judgments set status = 'decided', verdict = ${d.verdict}, reason = ${d.reason}, explanation = ${d.explanation},
        model = ${d.model}, prompt_version = ${d.promptVersion}, decided_at = ${new Date(now)}, reviewer = ${d.reviewer}
      where app_id = ${rt.app.id} and network_id = ${rt.id} and opportunity_id = ${packet.oppId} and revision = ${packet.revision}
        and packet_hash = ${packet.packetHash} and status = 'running' and claims = ${claims}
      returning 1 as written`;
    if (written.length) {
      this.recordHoldMetric(d.verdict, d.reason, Boolean(d.frontierLockBlocked));
      await this.auditJudgment(tx, rt, packet, d, now);
    }
  }

  private async auditJudgment(tx: SQL, rt: NetworkRuntime, packet: ReviewPacket, d: Decided, now: number): Promise<void> {
    await tx`insert into network.staff_audit (at, actor, action, target_type, target_id, mode, ok, detail, app_id)
      values (${new Date(now)}, 'review_judge', 'review_judgment', 'opportunity', ${packet.oppId}, 'real', true,
        ${{ revision: packet.revision, verdict: d.verdict, reason: d.reason, rubric: packet.rubric, packetHash: packet.packetHash }}::jsonb, ${rt.app.id})`;
    if (d.frontierLockBlocked) {
      await tx`insert into network.staff_audit (at, actor, action, target_type, target_id, mode, ok, detail, app_id)
        values (${new Date(now)}, 'review_judge', 'minor_frontier_lock_blocked', 'opportunity', ${packet.oppId}, 'real', false,
          ${{
            revision: packet.revision,
            rubric: packet.rubric,
            rosterHasMinor: packet.ageFacts.rosterHasMinor,
            attemptedProvider: d.frontierLockBlocked.attemptedProvider,
            attemptedModel: d.frontierLockBlocked.attemptedModel,
            phase: d.frontierLockBlocked.phase,
            holdCategory: "SafetyHold",
          }}::jsonb, ${rt.app.id})`;
    }
  }

  private async storedDecisions(rt: NetworkRuntime, items: readonly Item[]): Promise<ReviewJudgment[]> {
    const ids = [...new Set(items.map(i => i.packet.oppId))];
    const rows = await rt.scoped(tx => tx<StoredRow[]>`select opportunity_id, revision, packet_hash, base_packet_hash, rubric, verdict, reason, reviewer
      from network.review_judgments where app_id = ${rt.app.id} and network_id = ${rt.id} and status = 'decided'
        and opportunity_id = any(${tx.array(ids, "TEXT")})`);
    const judgments: ReviewJudgment[] = [];
    for (const { packet } of items) {
      const row = rows.find(r => r.opportunity_id === packet.oppId && r.revision === packet.revision && r.packet_hash === packet.packetHash);
      if (!row) continue;
      if (!isJudgeVerdict(row.verdict) || !isJudgeReason(row.reason) || !isRubric(row.rubric)) {
        this.o.log(`[review-judge] ${rt.id} ${packet.oppId} r${packet.revision}: a stored judgment does not parse; it is not applied`);
        continue;
      }
      judgments.push({
        oppId: packet.oppId, revision: packet.revision, verdict: row.verdict, reason: row.reason, reviewer: row.reviewer, rubric: row.rubric,
        basePacketHash: row.base_packet_hash, packetHash: row.packet_hash,
      });
    }
    return judgments;
  }

  private async purge(rt: NetworkRuntime, now: number, openCaseMembers: ReadonlySet<string>): Promise<void> {
    await rt.scoped(async tx => {
      await tx`delete from network.engine_judge_reservations where app_id = ${rt.app.id}
        and day < ${dayOf(now - reviewJudgmentRetentionMs)}`;
      await tx`delete from network.review_judge_reservations where app_id = ${rt.app.id} and receipts is null
        and day < ${dayOf(now - reviewJudgmentRetentionMs)}`;
      const rows = await tx<{ opportunity_id: string; revision: number; packet_hash: string; claimed_at: Date; member_ids: string[] }[]>`
        select opportunity_id, revision, packet_hash, claimed_at, member_ids from network.review_judgments
        where app_id = ${rt.app.id} and network_id = ${rt.id} and claimed_at <= ${new Date(now - reviewJudgmentRetentionMs)}
          and not (member_ids && ${tx.array([...openCaseMembers], "TEXT")})
        order by claimed_at limit 500`;
      const expired = rows.filter(r => !judgmentRetained(now - new Date(r.claimed_at).getTime(), r.member_ids.some(id => openCaseMembers.has(id))));
      if (!expired.length) return;
      await tx`delete from network.review_judgments r
        using unnest(
          ${tx.array(expired.map(x => x.opportunity_id), "TEXT")},
          ${tx.array(expired.map(x => x.revision), "int8")},
          ${tx.array(expired.map(x => x.packet_hash), "TEXT")}
        ) as d(opportunity_id, revision, packet_hash)
        where r.app_id = ${rt.app.id} and r.network_id = ${rt.id}
          and r.opportunity_id = d.opportunity_id and r.revision = d.revision::int and r.packet_hash = d.packet_hash`;
    });
  }
}
