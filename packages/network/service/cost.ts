// The cost ledger (mvp-plan item 12; docs/deploy.md section 7.3). What the backend spends, estimated
// per event, per app and per day, in network.cost_ledger (migration 0020). The service wraps the
// paid calls it makes with this module; the backend's ops tick adds the daily accruals and checks the
// budgets (deploy/backend/ops.ts).
//
//   kind           what is counted                                   price (USD, env override)
//   otp_verify     one Twilio Verify code sent (a phone login)        0.058   COST_TWILIO_VERIFY_USD
//   photo_rating   one Clef rating try, per photo sent (up to 4)       0.000425 COST_CLEF_PHOTO_USD (0.0017 for a member's 4 photos)
//   llm            one LLM HTTP attempt (core onResponse costMicro)   the provider's own price (Surplus reports it)
//   other          one relay Clef classifier call to Workers AI       COST_CLEF_RELAY_USD per call, else the engine's list price
//                  (provider workers_ai, detail.purpose             per input token (relayClefCost: clef-flash 0.09 USD per M)
//                  "relay_classifier"; relayClefEvent)
//   sms_fallback   one accepted SMS send or legacy fallback record   0.0083  COST_SMS_USD
//   blooio_line    one line for one day                              COST_BLOOIO_LINE_MONTHLY_USD / 30 (no default: from the contract)
//
// Rows hold codes and counts only: never a member id, a phone number or text. A write failure is
// logged and never fails the call it measures. Network code reads time from the Clock only.
//
// The relay classifier rows use kind "other": migration 0020 allows only the kinds below in its check
// constraint, and a dedicated `workers_ai_call` kind needs a new migration (the observatory owns them).
//
// The member conversation remains in Eliza; the service-side onboarding reader stays rules-only.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  costAccrualDaysPerMonth, costAmountWithFloor, costBudgetIsEnabled, costMicrosPerUsd, costOverrideValid,
  dailyCostIncludesLine, defaultBlooioLines, defaultClefPhotoMicros, defaultSmsMicros, defaultTwilioVerifyMicros,
  llmAttemptIsPriced, meteredPhotoQuantity, otpCostBasis, photoRaterIsMetered, photoResultIsBillable, relayCostBasis,
} from "../../core/src/generated/costLedger.ts";
import type { Clock } from "@thenetwork/core";
import type { ClientOptions, FallbackInfo, ResponseInfo, TrajectorySpanMeta } from "@thenetwork/core";
import type { AppId, AppInfo } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { retryParts, withRetry, type PhotoRater } from "../../platform/src/photos.ts";
import { estimateRelayClefTokens, relayClefCost, type RelayClefEvent } from "../../engine/src/relayClef.ts";

export type CostKind = "llm" | "photo_rating" | "otp_verify" | "blooio_line" | "sms_fallback" | "other";
/** An app, or "shared" for a cost no single app owns (the line). */
export type CostApp = AppId | "shared";

export interface CostRow {
  id: string; app: CostApp; day: string; at: number; kind: CostKind; provider: string;
  quantity: number; unitCostUsd: number | null; costUsd: number; estimated: boolean; detail: Record<string, string | number | boolean>;
}

export interface CostRates {
  twilioVerifyUsd: number;
  clefPhotoUsd: number;
  smsUsd: number;
  /** One Blooio line for a month. Undefined: not accrued (the price is not known yet). */
  blooioLineMonthlyUsd?: number;
  blooioLines: number;
  /** One relay Clef classifier call. Undefined: priced per input token at the engine's list price for the model. */
  clefRelayUsd?: number;
}

export const DEFAULT_RATES: CostRates = {
  twilioVerifyUsd: defaultTwilioVerifyMicros / costMicrosPerUsd,
  clefPhotoUsd: defaultClefPhotoMicros / costMicrosPerUsd,
  smsUsd: defaultSmsMicros / costMicrosPerUsd,
  blooioLines: defaultBlooioLines,
};

type Env = Record<string, string | undefined>;
const num = (env: Env, k: string): number | undefined => {
  const v = env[k];
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  if (!costOverrideValid(Number.isFinite(n), n)) throw new Error(`${k} must be a number of US dollars, 0 or more (got ${JSON.stringify(v)})`);
  return n;
};

/** The prices, with the COST_* overrides. */
export function costRatesFromEnv(env: Env = process.env): CostRates {
  return {
    twilioVerifyUsd: num(env, "COST_TWILIO_VERIFY_USD") ?? DEFAULT_RATES.twilioVerifyUsd,
    clefPhotoUsd: num(env, "COST_CLEF_PHOTO_USD") ?? DEFAULT_RATES.clefPhotoUsd,
    smsUsd: num(env, "COST_SMS_USD") ?? DEFAULT_RATES.smsUsd,
    blooioLineMonthlyUsd: num(env, "COST_BLOOIO_LINE_MONTHLY_USD"),
    blooioLines: num(env, "COST_BLOOIO_LINES") ?? DEFAULT_RATES.blooioLines,
    clefRelayUsd: num(env, "COST_CLEF_RELAY_USD"),
  };
}

/** Daily budgets: COST_BUDGET_DAILY_USD for everything, COST_BUDGET_DAILY_USD_<APP> per app (optional). */
export interface CostBudgets { daily?: number; byApp: Partial<Record<CostApp, number>> }
export function costBudgetsFromEnv(env: Env = process.env, apps: readonly string[] = ["ntwrk", "slop", "peon", "friends", "shared"]): CostBudgets {
  const byApp: Partial<Record<CostApp, number>> = {};
  for (const a of apps) { const v = num(env, `COST_BUDGET_DAILY_USD_${a.toUpperCase()}`); if (v !== undefined) byApp[a as CostApp] = v; }
  return { daily: num(env, "COST_BUDGET_DAILY_USD"), byApp };
}

/** The ledger's day: the UTC date of a time (YYYY-MM-DD). */
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Where rows go: Postgres in the service, an array in the simulation. */
export interface CostSink {
  /** Insert rows; a row whose id exists is replaced (daily accruals are written again each tick). */
  write(rows: CostRow[]): Promise<void>;
  /** Total per app for one day. */
  totals(day: string): Promise<Partial<Record<CostApp, number>>>;
}

export class MemoryCostSink implements CostSink {
  readonly rows = new Map<string, CostRow>();
  async write(rows: CostRow[]) { for (const r of rows) this.rows.set(r.id, r); }
  async totals(day: string) {
    const out: Partial<Record<CostApp, number>> = {};
    for (const r of this.rows.values()) if (r.day === day) out[r.app] = (out[r.app] ?? 0) + r.costUsd;
    return out;
  }
}

/** network.cost_ledger (migration 0020). The service login writes it (row-level security: network_service sees every row). */
export class PgCostSink implements CostSink {
  constructor(private sql: SQL) {}
  async write(rows: CostRow[]) {
    for (const r of rows) {
      await this.sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, quantity, unit_cost_usd, cost_usd, estimated, detail)
        values (${r.id}, ${r.app}, ${r.day}, ${new Date(r.at)}, ${r.kind}, ${r.provider}, ${r.quantity}, ${r.unitCostUsd}, ${r.costUsd}, ${r.estimated}, ${r.detail}::jsonb)
        on conflict (id) do update set at = excluded.at, quantity = excluded.quantity, unit_cost_usd = excluded.unit_cost_usd, cost_usd = excluded.cost_usd, detail = excluded.detail`;
    }
  }
  async totals(day: string) {
    const out: Partial<Record<CostApp, number>> = {};
    for (const r of await this.sql`select app_id, sum(cost_usd)::float8 as usd from network.cost_ledger where day = ${day} group by app_id` as { app_id: CostApp; usd: number }[]) out[r.app_id] = r.usd;
    return out;
  }
}

export interface CostEvent {
  app: CostApp; kind: CostKind; provider: string; costUsd: number;
  quantity?: number; unitCostUsd?: number; estimated?: boolean; detail?: CostRow["detail"];
}

export class CostLedger {
  readonly rates: CostRates;
  private readonly log: (line: string) => void;
  private readonly reviewCharges = new AsyncLocalStorage<CostRow[]>();
  constructor(private o: { sink: CostSink; clock: Clock; rates?: CostRates; log?: (line: string) => void }) {
    this.rates = o.rates ?? DEFAULT_RATES;
    this.log = o.log ?? (() => {});
  }

  async captureReviewCharges<T>(run: () => Promise<T>): Promise<{ result: T; receipts: readonly CostRow[] }> {
    const receipts: CostRow[] = [];
    const result = await this.reviewCharges.run(receipts, run);
    return { result, receipts };
  }

  /** One costed event. Never throws: a failed write is logged. */
  async record(e: CostEvent): Promise<void> {
    const at = this.o.clock.now();
    const row: CostRow = {
      id: `cost_${randomUUID()}`, app: e.app, day: dayOf(at), at, kind: e.kind, provider: e.provider,
      quantity: e.quantity ?? 1, unitCostUsd: e.unitCostUsd ?? null, costUsd: costAmountWithFloor(e.costUsd), estimated: e.estimated ?? true, detail: e.detail ?? {},
    };
    const captured = this.reviewCharges.getStore();
    if (captured && row.kind === "llm" && row.detail.purpose === "review_judge") {
      captured.push(row);
      return;
    }
    await this.o.sink.write([row]).catch(err => this.log(`[cost] a ${e.kind} row was not written: ${(err as Error).message}`));
  }

  /** OTP acceptance estimate. Blooio uses the configured text rate, not a Twilio Verify charge. */
  meterOtp(p: OtpProvider): OtpProvider {
    const pricing = otpCostBasis(p.name, p.name.startsWith("twilio"));
    if (pricing === "OtpUnmetered") return p;
    const ledger = this;
    return {
      name: p.name,
      async send(e164: string, app: AppInfo) {
        const r = await p.send(e164, app);
        // Not awaited: the row's write never changes how long a login request takes (no enumeration by time).
        const sms = pricing === "OtpSmsEstimate";
        const rate = sms ? ledger.rates.smsUsd : ledger.rates.twilioVerifyUsd;
        void ledger.record({ app: app.id, kind: "otp_verify", provider: p.name, costUsd: rate, unitCostUsd: rate,
          ...(sms ? { detail: { pricing: "sms_estimate", acceptance: "provider" } } : {}) });
        return r;
      },
      ...(p.check ? { check: (e164: string, code: string, ref?: string | null) => p.check!(e164, code, ref) } : {}),
    };
  }

  /**
   * The appearance rater, with one photo_rating row per rater call that reached the model, each try
   * counted on its own (a rater wrapped in withRetry is metered inside the retry, so three tries are
   * three rows): the price of one photo times the photos sent (Clef: 0.0017 USD for a member's 4
   * photos). A refusal (null: not a verified adult) reached nothing and costs nothing; an error is counted.
   */
  meterRater(r: PhotoRater, app: AppId = "slop"): PhotoRater {
    if (!photoRaterIsMetered(r.id)) return r;
    const parts = retryParts(r);
    if (parts) return withRetry(this.meterRater(parts.inner, app), parts.options);
    const ledger = this;
    return {
      id: r.id,
      async rate(subject, photos) {
        let charged = true;
        try { const s = await r.rate(subject, photos); charged = photoResultIsBillable(s === null); return s; }
        finally {
          if (charged) {
            const n = meteredPhotoQuantity(photos.length), unit = ledger.rates.clefPhotoUsd;
            await ledger.record({ app, kind: "photo_rating", provider: r.id, quantity: n, unitCostUsd: unit, costUsd: unit * n });
          }
        }
      },
    };
  }

  /**
   * The relay classifier's telemetry (engine relayClef.ts `onEvent`) for one app: one row per Clef call
   * that went to Workers AI ("ok", and "error" or "timeout", which may still be billed). A cached answer
   * or a miss made no call and costs nothing. The event never carries text; the row holds the model,
   * the outcome and the token count only.
   */
  relayClefEvent(app: CostApp): (e: RelayClefEvent) => void {
    return e => {
      const fixedRate = this.rates.clefRelayUsd;
      const pricing = relayCostBasis(e.outcome, fixedRate != null);
      if (pricing === "RelayUnmetered") return;
      const unit = pricing === "RelayFixedPrice" ? fixedRate! : relayClefCost(e.inputTokens ?? estimateRelayClefTokens(""), e.model);
      void this.record({
        app, kind: "other", provider: "workers_ai", costUsd: unit, unitCostUsd: unit,
        detail: { purpose: "relay_classifier", model: e.model, outcome: e.outcome, ...(e.inputTokens ? { inputTokens: e.inputTokens } : {}) },
      });
    };
  }

  /**
   * Hooks for a core LLM client (defaultLLM(ledger.llmHooks(app, "understand"))): one llm row per
   * HTTP attempt that the provider priced. Attempts with no cost (a timeout, a 5xx) write nothing.
   */
  llmHooks(
    app: CostApp,
    purpose: string,
    meta?: Omit<TrajectorySpanMeta, "app" | "name">,
  ): Pick<ClientOptions, "onResponse" | "onFallback" | "trajectoryMeta"> {
    return {
      trajectoryMeta: {
        app,
        name: purpose,
        ...meta,
      },
      onFallback: (fb: FallbackInfo) => {
        // Log fallback transition without mutating shared per-client closure state
        // (ResponseInfo.fallback already carries call-scoped fallback attribution).
        this.log(`[cost] llm fallback (${app}/${purpose}): ${fb.from} -> ${fb.to} (${fb.reason})`);
      },
      onResponse: (i: ResponseInfo) => {
        if (!llmAttemptIsPriced(i.costMicro)) return;
        let provider = "unknown";
        try { provider = new URL(i.baseUrl).hostname || "unknown"; } catch { /* malformed baseUrl */ }
        const fallbackCount = i.fallback ? 1 : 0;
        const fallbackFrom = i.fallback?.from;
        const fallbackTo = i.fallback?.to;
        const usage = i.usage as ResponseInfo["usage"] & { cachedPromptTokens?: number; cachedTokens?: number };
        const cachedPromptTokens = usage.cachedPromptTokens ?? usage.cachedTokens;
        const cacheWriteTokens = usage.cacheWriteTokens;
        const hasExtendedTelemetry = cachedPromptTokens !== undefined
          || cacheWriteTokens !== undefined
          || i.usage.reasoningTokens > 0
          || i.regrows > 0
          || i.finishReason !== undefined
          || i.ok === false
          || (typeof i.status === "number" && i.status !== 200)
          || fallbackCount > 0;
        const detail: CostRow["detail"] = {
          purpose,
          model: i.model,
          promptTokens: i.usage.promptTokens,
          completionTokens: i.usage.completionTokens,
          ...(cachedPromptTokens ? { cachedTokens: cachedPromptTokens } : {}),
          ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
          attempt: i.attempt,
          ...(Number.isFinite(i.latencyMs) && i.latencyMs >= 0 ? { latencyMs: Math.round(i.latencyMs) } : {}),
          ...(hasExtendedTelemetry ? {
            cachedPromptTokens: cachedPromptTokens ?? 0,
            cacheWriteTokens: cacheWriteTokens ?? 0,
            reasoningTokens: i.usage.reasoningTokens ?? 0,
            ...(typeof i.regrows === "number" ? { regrows: i.regrows } : {}),
            ...(i.finishReason ? { finishReason: i.finishReason } : {}),
            ...(typeof i.status === "number" ? { status: i.status } : {}),
            ...(typeof i.ok === "boolean" ? { ok: i.ok } : {}),
            ...(fallbackCount > 0 ? { fallbackCount } : {}),
            ...(fallbackFrom ? { fallbackFrom } : {}),
            ...(fallbackTo ? { fallbackTo } : {}),
          } : {}),
        };
        void this.record({
          app, kind: "llm", provider, costUsd: i.costMicro / costMicrosPerUsd, estimated: !i.costKnown,
          detail,
        });
      },
    };
  }

  /**
   * The daily accruals for one day: the Blooio line(s) (unless `line` is false) and the SMS fallbacks
   * per app. Written with fixed ids, so the ops tick can write them again (the counts grow during the day).
   */
  async accrue(day: string, smsFallbacks: Partial<Record<AppId, number>>, line = true): Promise<CostRow[]> {
    const at = this.o.clock.now();
    const rows: CostRow[] = [];
    const monthly = this.rates.blooioLineMonthlyUsd;
    if (dailyCostIncludesLine(line, monthly !== undefined, this.rates.blooioLines)) {
      const unit = monthly! / costAccrualDaysPerMonth;
      rows.push({ id: `blooio_line:${day}`, app: "shared", day, at, kind: "blooio_line", provider: "blooio", quantity: this.rates.blooioLines, unitCostUsd: unit, costUsd: unit * this.rates.blooioLines, estimated: true, detail: { monthlyUsd: monthly! } });
    }
    for (const [app, n] of Object.entries(smsFallbacks) as [AppId, number][]) {
      if (!n) continue;
      rows.push({ id: `sms_fallback:${app}:${day}`, app, day, at, kind: "sms_fallback", provider: "blooio_sms", quantity: n, unitCostUsd: this.rates.smsUsd, costUsd: n * this.rates.smsUsd, estimated: true, detail: {} });
    }
    if (rows.length) await this.o.sink.write(rows).catch(err => this.log(`[cost] daily accrual for ${day} not written: ${(err as Error).message}`));
    return rows;
  }

  totals(day: string) { return this.o.sink.totals(day); }

  async recordPerMauCost(input: PerMauCostInput): Promise<PerMauCostSnapshot> {
    return recordPerMauCost(this, input, this.o.clock.now());
  }
}

export type PerMauCostCategory =
  | "llm"
  | "review_judge"
  | "video_avatar"
  | "compute"
  | "messaging_sms"
  | "messaging_whatsapp"
  | "messaging_imessage"
  | "messaging_email"
  | "messaging_telegram";

export interface PerMauCostInput {
  app: CostApp;
  city: string;
  category: PerMauCostCategory;
  provider: string;
  costUsd: number;
  activeMau: number;
  quantity?: number;
  unitCostUsd?: number;
  estimated?: boolean;
  detail?: CostRow["detail"];
}

export interface PerMauCostSnapshot {
  day: string;
  app: CostApp;
  city: string;
  category: PerMauCostCategory;
  costUsd: number;
  activeMau: number;
  costPerMauUsd: number;
}

function ledgerKindForPerMauCategory(category: PerMauCostCategory): CostKind {
  if (category === "llm" || category === "review_judge") return "llm";
  if (category === "messaging_sms") return "sms_fallback";
  return "other";
}

/**
 * Record a city- and category-scoped cost event with per-MAU metering across LLM, review judge,
 * video avatar, compute, and multi-channel messaging. Never writes PII or member IDs.
 */
export async function recordPerMauCost(
  ledger: CostLedger,
  input: PerMauCostInput,
  nowMs?: number,
): Promise<PerMauCostSnapshot> {
  const city = input.city.trim().toLowerCase() || "global";
  const activeMau = Math.max(1, Math.floor(Number.isFinite(input.activeMau) ? input.activeMau : 1));
  const costUsd = costAmountWithFloor(Number.isFinite(input.costUsd) ? input.costUsd : 0);
  const costPerMauUsd = Math.round((costUsd / activeMau) * 1_000_000) / 1_000_000;
  const kind = ledgerKindForPerMauCategory(input.category);
  const purpose = input.category === "review_judge" ? "review_judge" : `per_mau_${input.category}`;
  await ledger.record({
    app: input.app,
    kind,
    provider: input.provider,
    costUsd,
    ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
    ...(input.unitCostUsd !== undefined ? { unitCostUsd: input.unitCostUsd } : {}),
    estimated: input.estimated ?? true,
    detail: {
      ...(input.detail ?? {}),
      purpose,
      costCategory: input.category,
      city,
      activeMau,
      costPerMauUsd,
    },
  });
  return {
    day: nowMs !== undefined ? dayOf(nowMs) : "",
    app: input.app,
    city,
    category: input.category,
    costUsd,
    activeMau,
    costPerMauUsd,
  };
}

export interface CashflowThrottleInput {
  dailySpendUsd: number;
  dailyRevenueUsd: number;
  activeMau: number;
  treasuryBalanceUsd?: number;
  maxCostPerMauDailyUsd?: number;
  minRunwayDays?: number;
  burnRatioLimit?: number;
  categorySpendUsd?: Partial<Record<PerMauCostCategory, number>>;
}

export interface CashflowThrottleDecision {
  mode: "normal" | "conserve" | "critical";
  throttleFactor: number;
  costPerMauDailyUsd: number;
  projectedMonthlyCostPerMauUsd: number;
  netCashflowDailyUsd: number;
  runwayDays: number | null;
  allowVideoAvatar: boolean;
  allowPaidCompute: boolean;
  /** Minor safety review judge is NEVER throttled by cashflow controls. */
  allowMinorSafetyReviewJudge: true;
  reasons: string[];
}

/**
 * Evaluate cashflow-aware throttling from daily spend, revenue, treasury runway, and per-MAU cost.
 * Discretionary spend (video avatars, paid external compute) sheds load first; minor safety review
 * judging is always exempt.
 */
export function evaluateCashflowThrottle(input: CashflowThrottleInput): CashflowThrottleDecision {
  const dailySpendUsd = Math.max(0, Number.isFinite(input.dailySpendUsd) ? input.dailySpendUsd : 0);
  const dailyRevenueUsd = Math.max(0, Number.isFinite(input.dailyRevenueUsd) ? input.dailyRevenueUsd : 0);
  const activeMau = Math.max(1, Math.floor(Number.isFinite(input.activeMau) ? input.activeMau : 1));
  const maxCostPerMauDailyUsd = Math.max(0.0001, input.maxCostPerMauDailyUsd ?? 0.05);
  const minRunwayDays = Math.max(1, input.minRunwayDays ?? 30);
  const burnRatioLimit = Math.max(0.1, input.burnRatioLimit ?? 0.85);

  const costPerMauDailyUsd = Math.round((dailySpendUsd / activeMau) * 1_000_000) / 1_000_000;
  const projectedMonthlyCostPerMauUsd = Math.round(costPerMauDailyUsd * 30 * 10_000) / 10_000;
  const netCashflowDailyUsd = Math.round((dailyRevenueUsd - dailySpendUsd) * 10_000) / 10_000;
  const dailyNetBurn = Math.max(0, dailySpendUsd - dailyRevenueUsd);
  const runwayDays = dailyNetBurn > 0 && input.treasuryBalanceUsd !== undefined && Number.isFinite(input.treasuryBalanceUsd)
    ? Math.max(0, Math.floor(input.treasuryBalanceUsd / dailyNetBurn))
    : null;

  const reasons: string[] = [];
  let mode: CashflowThrottleDecision["mode"] = "normal";

  if (runwayDays !== null && runwayDays < Math.max(7, Math.floor(minRunwayDays / 3))) {
    mode = "critical";
    reasons.push("runway_critical");
  } else if (runwayDays !== null && runwayDays < minRunwayDays) {
    mode = "conserve";
    reasons.push("runway_low");
  }

  if (costPerMauDailyUsd > maxCostPerMauDailyUsd * 2) {
    mode = "critical";
    reasons.push("cost_per_mau_critical");
  } else if (costPerMauDailyUsd > maxCostPerMauDailyUsd) {
    if (mode === "normal") mode = "conserve";
    reasons.push("cost_per_mau_elevated");
  }

  if (dailyRevenueUsd > 0 && dailySpendUsd > dailyRevenueUsd * 1.5 && runwayDays !== null) {
    mode = "critical";
    reasons.push("burn_exceeds_revenue_critical");
  } else if (dailyRevenueUsd > 0 && dailySpendUsd > dailyRevenueUsd * burnRatioLimit) {
    if (mode === "normal") mode = "conserve";
    reasons.push("burn_ratio_elevated");
  }

  const videoSpend = Math.max(0, input.categorySpendUsd?.video_avatar ?? 0);
  const videoShareHigh = dailySpendUsd > 0 && videoSpend / dailySpendUsd > 0.3;

  return {
    mode,
    throttleFactor: mode === "normal" ? 1 : mode === "conserve" ? 0.5 : 0.15,
    costPerMauDailyUsd,
    projectedMonthlyCostPerMauUsd,
    netCashflowDailyUsd,
    runwayDays,
    allowVideoAvatar: mode === "normal" || (mode === "conserve" && !videoShareHigh),
    allowPaidCompute: mode !== "critical",
    allowMinorSafetyReviewJudge: true,
    reasons,
  };
}

export interface BudgetLine { scope: CostApp | "total"; usedUsd: number; budgetUsd: number; share: number }

/** Each budget that is set, with what the day used so far. */
export function budgetLines(totals: Partial<Record<CostApp, number>>, b: CostBudgets): BudgetLine[] {
  const out: BudgetLine[] = [];
  const used = (x: number) => Math.round(x * 10_000) / 10_000;
  const total = Object.values(totals).reduce((s, x) => s + (x ?? 0), 0);
  if (b.daily !== undefined && costBudgetIsEnabled(b.daily)) out.push({ scope: "total", usedUsd: used(total), budgetUsd: b.daily, share: total / b.daily });
  for (const [app, budget] of Object.entries(b.byApp) as [CostApp, number][]) {
    if (!costBudgetIsEnabled(budget)) continue;
    const u = totals[app] ?? 0;
    out.push({ scope: app, usedUsd: used(u), budgetUsd: budget, share: u / budget });
  }
  return out;
}
