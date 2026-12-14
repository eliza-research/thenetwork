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
import {
  classifyCashflowThrottle,
  paidGrowthAllowed,
  type ThrottleState,
} from "../../core/src/generated/corpTreasury.ts";
import type { Clock } from "@thenetwork/core";
import type { ClientOptions, FallbackInfo, ResponseInfo, TrajectorySpanMeta } from "@thenetwork/core";
import type { AppId, AppInfo } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { retryParts, withRetry, type PhotoRater } from "../../platform/src/photos.ts";
import { estimateRelayClefTokens, relayClefCost, type RelayClefEvent } from "../../engine/src/relayClef.ts";

export type CostKind =
  | "llm"
  | "photo_rating"
  | "otp_verify"
  | "blooio_line"
  | "sms_fallback"
  | "video_avatar"
  | "meeting_bot"
  | "gpu_cluster"
  | "channel_rcs"
  | "ts_human_escalation"
  | "other";
export type CostTier = "free" | "paid" | "vip" | "enterprise" | "unknown";
export type CostAgeBand = "adult" | "minor" | "unknown";
/** Minor cohorts carry a 1.35x safety and frontier-judge load multiplier in rolling 30-day COGS views. */
export const MINOR_COGS_LOAD_MULTIPLIER = 1.35;

/** An app, or "shared" for a cost no single app owns (the line). */
export type CostApp = AppId | "shared";

export interface CostRow {
  id: string; app: CostApp; day: string; at: number; kind: CostKind; provider: string;
  quantity: number; unitCostUsd: number | null; costUsd: number; estimated: boolean;
  cohortId?: string; tier?: CostTier; ageBand?: CostAgeBand;
  detail: Record<string, string | number | boolean>;
}

const VALID_COST_TIERS: ReadonlySet<CostTier> = new Set(["free", "paid", "vip", "enterprise", "unknown"]);
const VALID_COST_AGE_BANDS: ReadonlySet<CostAgeBand> = new Set(["adult", "minor", "unknown"]);

/** Reject raw email addresses or E.164 phone numbers in anonymized cohort labels. */
export function isAnonymizedCohortId(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (trimmed.includes("@")) return false;
  if (/^\+?[0-9]{7,}$/.test(trimmed.replace(/[\s().-]/g, ""))) return false;
  return true;
}

export function sanitizeCohortId(value: string | undefined): string {
  if (!value) return "unassigned";
  const normalized = value.trim().toLowerCase();
  if (!isAnonymizedCohortId(normalized)) return "unassigned";
  return normalized;
}

function normalizeCostTier(value: CostTier | undefined): CostTier {
  return value && VALID_COST_TIERS.has(value) ? value : "unknown";
}

function normalizeCostAgeBand(value: CostAgeBand | undefined): CostAgeBand {
  return value && VALID_COST_AGE_BANDS.has(value) ? value : "unknown";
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

const count = (env: Env, k: string): number | undefined => {
  const v = env[k];
  if (v === undefined || v.trim() === "") return undefined;
  if (!/^\d+$/.test(v.trim())) throw new Error(`${k} must be a whole number of lines, 0 or more (got ${JSON.stringify(v)})`);
  return Number(v.trim());
};

/** The prices, with the COST_* overrides. */
export function costRatesFromEnv(env: Env = process.env): CostRates {
  return {
    twilioVerifyUsd: num(env, "COST_TWILIO_VERIFY_USD") ?? DEFAULT_RATES.twilioVerifyUsd,
    clefPhotoUsd: num(env, "COST_CLEF_PHOTO_USD") ?? DEFAULT_RATES.clefPhotoUsd,
    smsUsd: num(env, "COST_SMS_USD") ?? DEFAULT_RATES.smsUsd,
    blooioLineMonthlyUsd: num(env, "COST_BLOOIO_LINE_MONTHLY_USD"),
    blooioLines: count(env, "COST_BLOOIO_LINES") ?? DEFAULT_RATES.blooioLines,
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

/** network.cost_ledger (migrations 0020 and 0131). The service login writes it (row-level security: network_service sees every row). */
export class PgCostSink implements CostSink {
  constructor(private sql: SQL) {}
  async write(rows: CostRow[]) {
    for (const r of rows) {
      const cohortId = sanitizeCohortId(r.cohortId);
      const tier = normalizeCostTier(r.tier);
      const ageBand = normalizeCostAgeBand(r.ageBand);
      await this.sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, quantity, unit_cost_usd, cost_usd, estimated, cohort_id, tier, age_band, detail)
        values (${r.id}, ${r.app}, ${r.day}, ${new Date(r.at)}, ${r.kind}, ${r.provider}, ${r.quantity}, ${r.unitCostUsd}, ${r.costUsd}, ${r.estimated}, ${cohortId}, ${tier}, ${ageBand}, ${r.detail}::jsonb)
        on conflict (id) do update set at = excluded.at, quantity = excluded.quantity, unit_cost_usd = excluded.unit_cost_usd, cost_usd = excluded.cost_usd, cohort_id = excluded.cohort_id, tier = excluded.tier, age_band = excluded.age_band, detail = excluded.detail`;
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
  quantity?: number; unitCostUsd?: number; estimated?: boolean;
  cohortId?: string; tier?: CostTier; ageBand?: CostAgeBand;
  detail?: CostRow["detail"];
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
      quantity: e.quantity ?? 1, unitCostUsd: e.unitCostUsd ?? null, costUsd: costAmountWithFloor(e.costUsd),
      estimated: e.estimated ?? true,
      cohortId: sanitizeCohortId(e.cohortId),
      tier: normalizeCostTier(e.tier),
      ageBand: normalizeCostAgeBand(e.ageBand),
      detail: e.detail ?? {},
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
  | "meeting_bot"
  | "compute"
  | "gpu_cluster"
  | "messaging_sms"
  | "messaging_rcs"
  | "messaging_whatsapp"
  | "messaging_imessage"
  | "messaging_email"
  | "messaging_telegram"
  | "ts_human_escalation";

export interface PerMauCostInput {
  app: CostApp;
  city: string;
  category: PerMauCostCategory;
  provider: string;
  costUsd: number;
  activeMau: number;
  cohortId?: string;
  tier?: CostTier;
  ageBand?: CostAgeBand;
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
  kind: CostKind;
  cohortId: string;
  tier: CostTier;
  ageBand: CostAgeBand;
  costUsd: number;
  activeMau: number;
  costPerMauUsd: number;
  minorLoadMultiplier: number;
  effectiveCostPerMauUsd: number;
}

export function ledgerKindForPerMauCategory(category: PerMauCostCategory): CostKind {
  if (category === "llm" || category === "review_judge") return "llm";
  if (category === "video_avatar") return "video_avatar";
  if (category === "meeting_bot") return "meeting_bot";
  if (category === "compute" || category === "gpu_cluster") return "gpu_cluster";
  if (category === "messaging_sms") return "sms_fallback";
  if (category === "messaging_rcs") return "channel_rcs";
  if (category === "ts_human_escalation") return "ts_human_escalation";
  return "other";
}

/**
 * Record a city- and cohort-attributed cost event with per-MAU metering across LLM, review judge,
 * video avatar, meeting bot, GPU compute, multi-channel messaging, and T&S human escalations.
 * Never writes raw PII or member IDs.
 */
export async function recordPerMauCost(
  ledger: CostLedger,
  input: PerMauCostInput,
  nowMs?: number,
): Promise<PerMauCostSnapshot> {
  const city = input.city.trim().toLowerCase() || "global";
  const cohortId = sanitizeCohortId(input.cohortId ?? `${city}_${input.app}`);
  const tier = normalizeCostTier(input.tier);
  const ageBand = normalizeCostAgeBand(input.ageBand);
  const activeMau = Math.max(1, Math.floor(Number.isFinite(input.activeMau) ? input.activeMau : 1));
  const costUsd = costAmountWithFloor(Number.isFinite(input.costUsd) ? input.costUsd : 0);
  const minorLoadMultiplier = ageBand === "minor" ? MINOR_COGS_LOAD_MULTIPLIER : 1;
  const costPerMauUsd = Math.round((costUsd / activeMau) * 1_000_000) / 1_000_000;
  const effectiveCostPerMauUsd = Math.round(((costUsd * minorLoadMultiplier) / activeMau) * 1_000_000) / 1_000_000;
  const kind = ledgerKindForPerMauCategory(input.category);
  const purpose = input.category === "review_judge" ? "review_judge" : `per_mau_${input.category}`;
  await ledger.record({
    app: input.app,
    kind,
    provider: input.provider,
    costUsd,
    cohortId,
    tier,
    ageBand,
    ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
    ...(input.unitCostUsd !== undefined ? { unitCostUsd: input.unitCostUsd } : {}),
    estimated: input.estimated ?? true,
    detail: {
      ...(input.detail ?? {}),
      purpose,
      costCategory: input.category,
      city,
      cohortId,
      tier,
      ageBand,
      activeMau,
      costPerMauUsd,
      minorLoadMultiplier,
      effectiveCostPerMauUsd,
    },
  });
  return {
    day: nowMs !== undefined ? dayOf(nowMs) : "",
    app: input.app,
    city,
    category: input.category,
    kind,
    cohortId,
    tier,
    ageBand,
    costUsd,
    activeMau,
    costPerMauUsd,
    minorLoadMultiplier,
    effectiveCostPerMauUsd,
  };
}

export interface Rolling30dPerMauCohortRow {
  asOfDay: string;
  appId: CostApp;
  cohortId: string;
  tier: CostTier;
  ageBand: CostAgeBand;
  eventCount30d: number;
  activeMau: number;
  totalCost30dUsd: number;
  minorLoadMultiplier: number;
  costPerMau30dUsd: number;
  effectiveCostPerMau30dUsd: number;
}

export interface AgeBandCogsSummary {
  ageBand: CostAgeBand;
  totalCost30dUsd: number;
  activeMau: number;
  minorLoadMultiplier: number;
  costPerMau30dUsd: number;
  effectiveCostPerMau30dUsd: number;
}

export interface Rolling30dPerMauCogsReport {
  asOfDay: string;
  windowStartDay: string;
  cohorts: Rolling30dPerMauCohortRow[];
  adult: AgeBandCogsSummary;
  minor: AgeBandCogsSummary;
  unknown: AgeBandCogsSummary;
  blended: {
    totalCost30dUsd: number;
    effectiveTotalCost30dUsd: number;
    activeMau: number;
    costPerMau30dUsd: number;
    effectiveCostPerMau30dUsd: number;
  };
  byKind: Partial<Record<CostKind, number>>;
}

function roundUsd6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function subtractUtcDays(dayIso: string, days: number): string {
  const parsed = Date.parse(`${dayIso}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid UTC day: ${dayIso}`);
  return new Date(parsed - days * 86_400_000).toISOString().slice(0, 10);
}

function summarizeAgeBand(
  ageBand: CostAgeBand,
  cohorts: readonly Rolling30dPerMauCohortRow[],
  mauOverride?: number,
): AgeBandCogsSummary {
  const matching = cohorts.filter(c => c.ageBand === ageBand);
  const totalCost30dUsd = roundUsd6(matching.reduce((s, c) => s + c.totalCost30dUsd, 0));
  const rawMau = mauOverride !== undefined ? Math.max(0, Math.floor(mauOverride)) : matching.reduce((s, c) => s + c.activeMau, 0);
  const minorLoadMultiplier = ageBand === "minor" ? MINOR_COGS_LOAD_MULTIPLIER : 1;
  const costPerMau30dUsd = rawMau > 0 ? roundUsd6(totalCost30dUsd / rawMau) : 0;
  const effectiveCostPerMau30dUsd = rawMau > 0 ? roundUsd6((totalCost30dUsd * minorLoadMultiplier) / rawMau) : 0;
  return {
    ageBand,
    totalCost30dUsd,
    activeMau: rawMau,
    minorLoadMultiplier,
    costPerMau30dUsd,
    effectiveCostPerMau30dUsd,
  };
}

function buildRolling30dReport(
  asOfDay: string,
  windowStartDay: string,
  cohorts: Rolling30dPerMauCohortRow[],
  byKind: Partial<Record<CostKind, number>>,
  mauOverrides?: { adultMau?: number; minorMau?: number },
): Rolling30dPerMauCogsReport {
  const adult = summarizeAgeBand("adult", cohorts, mauOverrides?.adultMau);
  const minor = summarizeAgeBand("minor", cohorts, mauOverrides?.minorMau);
  const unknown = summarizeAgeBand("unknown", cohorts);
  const totalCost30dUsd = roundUsd6(adult.totalCost30dUsd + minor.totalCost30dUsd + unknown.totalCost30dUsd);
  const effectiveTotalCost30dUsd = roundUsd6(
    adult.totalCost30dUsd * adult.minorLoadMultiplier +
    minor.totalCost30dUsd * minor.minorLoadMultiplier +
    unknown.totalCost30dUsd * unknown.minorLoadMultiplier,
  );
  const activeMau = adult.activeMau + minor.activeMau + unknown.activeMau;
  return {
    asOfDay,
    windowStartDay,
    cohorts,
    adult,
    minor,
    unknown,
    blended: {
      totalCost30dUsd,
      effectiveTotalCost30dUsd,
      activeMau,
      costPerMau30dUsd: activeMau > 0 ? roundUsd6(totalCost30dUsd / activeMau) : 0,
      effectiveCostPerMau30dUsd: activeMau > 0 ? roundUsd6(effectiveTotalCost30dUsd / activeMau) : 0,
    },
    byKind,
  };
}

/** Pure in-memory rolling 30-day per-MAU COGS aggregator separating adult vs minor (1.35x load). */
export function computeRolling30dPerMauCogs(
  rows: readonly CostRow[],
  opts: { asOfDay: string; appId?: CostApp; cohortId?: string; ageBand?: CostAgeBand; adultMau?: number; minorMau?: number },
): Rolling30dPerMauCogsReport {
  const windowStartDay = subtractUtcDays(opts.asOfDay, 29);
  const grouped = new Map<string, {
    appId: CostApp; cohortId: string; tier: CostTier; ageBand: CostAgeBand;
    totalCostUsd: number; eventCount: number; activeMau: number;
  }>();
  const byKind: Partial<Record<CostKind, number>> = {};

  for (const r of rows) {
    if (r.day < windowStartDay || r.day > opts.asOfDay) continue;
    if (opts.appId && r.app !== opts.appId) continue;
    const cohortId = sanitizeCohortId(r.cohortId);
    const tier = normalizeCostTier(r.tier);
    const ageBand = normalizeCostAgeBand(r.ageBand);
    if (opts.cohortId && cohortId !== sanitizeCohortId(opts.cohortId)) continue;
    if (opts.ageBand && ageBand !== opts.ageBand) continue;

    byKind[r.kind] = roundUsd6((byKind[r.kind] ?? 0) + r.costUsd);
    const key = `${r.app}|${cohortId}|${tier}|${ageBand}`;
    const existing = grouped.get(key);
    const rowMau = typeof r.detail.activeMau === "number" && Number.isFinite(r.detail.activeMau)
      ? Math.max(1, Math.floor(r.detail.activeMau))
      : 1;
    if (existing) {
      existing.totalCostUsd += r.costUsd;
      existing.eventCount += 1;
      existing.activeMau = Math.max(existing.activeMau, rowMau);
    } else {
      grouped.set(key, {
        appId: r.app,
        cohortId,
        tier,
        ageBand,
        totalCostUsd: r.costUsd,
        eventCount: 1,
        activeMau: rowMau,
      });
    }
  }

  const cohorts: Rolling30dPerMauCohortRow[] = [...grouped.values()]
    .sort((a, b) =>
      a.appId.localeCompare(b.appId) ||
      a.ageBand.localeCompare(b.ageBand) ||
      a.cohortId.localeCompare(b.cohortId) ||
      a.tier.localeCompare(b.tier),
    )
    .map(g => {
      const minorLoadMultiplier = g.ageBand === "minor" ? MINOR_COGS_LOAD_MULTIPLIER : 1;
      const totalCost30dUsd = roundUsd6(g.totalCostUsd);
      return {
        asOfDay: opts.asOfDay,
        appId: g.appId,
        cohortId: g.cohortId,
        tier: g.tier,
        ageBand: g.ageBand,
        eventCount30d: g.eventCount,
        activeMau: g.activeMau,
        totalCost30dUsd,
        minorLoadMultiplier,
        costPerMau30dUsd: roundUsd6(totalCost30dUsd / g.activeMau),
        effectiveCostPerMau30dUsd: roundUsd6((totalCost30dUsd * minorLoadMultiplier) / g.activeMau),
      };
    });

  return buildRolling30dReport(opts.asOfDay, windowStartDay, cohorts, byKind, {
    adultMau: opts.adultMau,
    minorMau: opts.minorMau,
  });
}

/** Query the Postgres rolling 30-day per-MAU COGS view (`network.cost_ledger_rolling_30d_per_mau`). */
export async function queryRolling30dPerMauCogs(
  sql: SQL,
  opts: { asOfDay: string; appId?: CostApp; cohortId?: string; ageBand?: CostAgeBand },
): Promise<Rolling30dPerMauCogsReport> {
  const windowStartDay = subtractUtcDays(opts.asOfDay, 29);
  const appFilter = opts.appId ?? null;
  const cohortFilter = opts.cohortId ? sanitizeCohortId(opts.cohortId) : null;
  const ageBandFilter = opts.ageBand ?? null;

  const cohortRows = await sql`
    select
      as_of_day::text as as_of_day,
      app_id,
      cohort_id,
      tier,
      age_band,
      event_count_30d::int as event_count_30d,
      active_mau::int as active_mau,
      total_cost_30d_usd::float8 as total_cost_30d_usd,
      minor_load_multiplier::float8 as minor_load_multiplier,
      cost_per_mau_30d_usd::float8 as cost_per_mau_30d_usd,
      effective_cost_per_mau_30d_usd::float8 as effective_cost_per_mau_30d_usd
    from network.cost_ledger_rolling_30d_per_mau
    where as_of_day = ${opts.asOfDay}::date
      and (${appFilter}::text is null or app_id = ${appFilter}::text)
      and (${cohortFilter}::text is null or cohort_id = ${cohortFilter}::text)
      and (${ageBandFilter}::text is null or age_band = ${ageBandFilter}::text)
    order by app_id, age_band, cohort_id, tier
  ` as Array<{
    as_of_day: string; app_id: CostApp; cohort_id: string; tier: CostTier; age_band: CostAgeBand;
    event_count_30d: number; active_mau: number; total_cost_30d_usd: number;
    minor_load_multiplier: number; cost_per_mau_30d_usd: number; effective_cost_per_mau_30d_usd: number;
  }>;

  const kindRows = await sql`
    select kind, sum(cost_usd)::float8 as usd
    from network.cost_ledger
    where day between ${windowStartDay}::date and ${opts.asOfDay}::date
      and (${appFilter}::text is null or app_id = ${appFilter}::text)
      and (${cohortFilter}::text is null or cohort_id = ${cohortFilter}::text)
      and (${ageBandFilter}::text is null or age_band = ${ageBandFilter}::text)
    group by kind
  ` as Array<{ kind: CostKind; usd: number }>;

  const byKind: Partial<Record<CostKind, number>> = {};
  for (const r of kindRows) byKind[r.kind] = roundUsd6(r.usd);

  const cohorts: Rolling30dPerMauCohortRow[] = cohortRows.map(r => ({
    asOfDay: r.as_of_day,
    appId: r.app_id,
    cohortId: r.cohort_id,
    tier: r.tier,
    ageBand: r.age_band,
    eventCount30d: r.event_count_30d,
    activeMau: r.active_mau,
    totalCost30dUsd: roundUsd6(r.total_cost_30d_usd),
    minorLoadMultiplier: r.minor_load_multiplier,
    costPerMau30dUsd: roundUsd6(r.cost_per_mau_30d_usd),
    effectiveCostPerMau30dUsd: roundUsd6(r.effective_cost_per_mau_30d_usd),
  }));

  return buildRolling30dReport(opts.asOfDay, windowStartDay, cohorts, byKind);
}

export type CashflowThrottleState = "NORMAL" | "CAUTIOUS" | "CONSERVE" | "FREEZE_PAID_GROWTH";

export function toCashflowThrottleState(throttle: ThrottleState): CashflowThrottleState {
  if (throttle === "ThrottleFreezePaidGrowth") return "FREEZE_PAID_GROWTH";
  if (throttle === "ThrottleConserve") return "CONSERVE";
  if (throttle === "ThrottleCautious") return "CAUTIOUS";
  return "NORMAL";
}

export interface CashflowThrottleInput {
  dailySpendUsd: number;
  dailyRevenueUsd: number;
  activeMau: number;
  treasuryBalanceUsd?: number;
  maxCostPerMauDailyUsd?: number;
  minRunwayDays?: number;
  burnRatioLimit?: number;
  /** Optional rolling 30-day per-MAU COGS override (USD). Defaults to projectedMonthlyCostPerMauUsd. */
  rolling30dCogsPerMauUsd?: number;
  /** Optional explicit runway in months. Defaults to floor(runwayDays / 30) when net burn > 0. */
  runwayMonths?: number | null;
  /** Optional human Trust & Safety escalation ratio in [0, 1] (target <= 0.10, kill > 0.15). */
  tsEscalationRatio?: number;
  categorySpendUsd?: Partial<Record<PerMauCostCategory, number>>;
}

export interface CashflowThrottleDecision {
  mode: "normal" | "conserve" | "critical";
  state: CashflowThrottleState;
  specThrottle: ThrottleState;
  throttleFactor: number;
  paidGrowthMultiplier: number;
  allowPaidGrowth: boolean;
  costPerMauDailyUsd: number;
  projectedMonthlyCostPerMauUsd: number;
  rolling30dCogsPerMauUsd: number;
  netCashflowDailyUsd: number;
  runwayDays: number | null;
  runwayMonths: number | null;
  tsEscalationRatio: number;
  allowVideoAvatar: boolean;
  allowPaidCompute: boolean;
  /** Minor safety review judge is NEVER throttled by cashflow controls. */
  allowMinorSafetyReviewJudge: true;
  reasons: string[];
}

/**
 * Evaluate cashflow-aware throttling from daily spend, revenue, treasury runway, rolling 30-day
 * per-MAU COGS, and human T&S escalation ratio using the formal `corpTreasury` 4-state throttle
 * (`NORMAL -> CAUTIOUS -> CONSERVE -> FREEZE_PAID_GROWTH`). Discretionary spend and paid growth
 * shed load first; minor safety review judging is always exempt.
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
  const rolling30dCogsPerMauUsd =
    input.rolling30dCogsPerMauUsd !== undefined && Number.isFinite(input.rolling30dCogsPerMauUsd)
      ? Math.max(0, Math.round(input.rolling30dCogsPerMauUsd * 10_000) / 10_000)
      : projectedMonthlyCostPerMauUsd;
  const netCashflowDailyUsd = Math.round((dailyRevenueUsd - dailySpendUsd) * 10_000) / 10_000;
  const dailyNetBurn = Math.max(0, dailySpendUsd - dailyRevenueUsd);
  const runwayDays = dailyNetBurn > 0 && input.treasuryBalanceUsd !== undefined && Number.isFinite(input.treasuryBalanceUsd)
    ? Math.max(0, Math.floor(input.treasuryBalanceUsd / dailyNetBurn))
    : null;
  const runwayMonths =
    input.runwayMonths !== undefined
      ? (input.runwayMonths !== null && Number.isFinite(input.runwayMonths) ? Math.max(0, Math.floor(input.runwayMonths)) : null)
      : (runwayDays !== null ? Math.floor(runwayDays / 30) : null);
  const tsEscalationRatio =
    input.tsEscalationRatio !== undefined && Number.isFinite(input.tsEscalationRatio)
      ? Math.max(0, Math.min(1, input.tsEscalationRatio))
      : 0;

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

  const cogsCents = Math.round(rolling30dCogsPerMauUsd * 100);
  const runwayMonthsArg = runwayMonths === null ? -1 : runwayMonths;
  const tsEscalationBps = Math.round(tsEscalationRatio * 10_000);
  let specThrottle: ThrottleState = classifyCashflowThrottle(cogsCents, runwayMonthsArg, tsEscalationBps);

  if (tsEscalationBps > 1500) reasons.push("ts_escalation_kill");
  else if (tsEscalationBps > 1250) reasons.push("ts_escalation_conserve");
  else if (tsEscalationBps > 1000) reasons.push("ts_escalation_cautious");

  if (cogsCents > 250) reasons.push("rolling_30d_cogs_kill");
  else if (cogsCents > 215) reasons.push("rolling_30d_cogs_conserve");
  else if (cogsCents > 180) reasons.push("rolling_30d_cogs_cautious");

  if (runwayMonths !== null && runwayMonths < 3) reasons.push("runway_months_freeze");
  else if (runwayMonths !== null && runwayMonths < 6) reasons.push("runway_months_conserve");
  else if (runwayMonths !== null && runwayMonths < 12) reasons.push("runway_months_cautious");

  // Reconcile formal 4-state throttle and legacy 3-level mode so neither can weaken the other.
  if (mode === "critical") {
    specThrottle = "ThrottleFreezePaidGrowth";
  } else if (specThrottle === "ThrottleFreezePaidGrowth") {
    mode = "critical";
  } else if (specThrottle === "ThrottleConserve" && mode === "normal") {
    mode = "conserve";
  } else if (mode === "conserve" && (specThrottle === "ThrottleNormal" || specThrottle === "ThrottleCautious")) {
    specThrottle = "ThrottleConserve";
  }

  const state = toCashflowThrottleState(specThrottle);
  const allowPaidGrowth = paidGrowthAllowed(specThrottle);
  const paidGrowthMultiplier =
    state === "NORMAL" ? 1 : state === "CAUTIOUS" ? 0.75 : state === "CONSERVE" ? 0.35 : 0;

  const videoSpend = Math.max(0, input.categorySpendUsd?.video_avatar ?? 0);
  const videoShareHigh = dailySpendUsd > 0 && videoSpend / dailySpendUsd > 0.3;

  return {
    mode,
    state,
    specThrottle,
    throttleFactor: mode === "normal" ? 1 : mode === "conserve" ? 0.5 : 0.15,
    paidGrowthMultiplier,
    allowPaidGrowth,
    costPerMauDailyUsd,
    projectedMonthlyCostPerMauUsd,
    rolling30dCogsPerMauUsd,
    netCashflowDailyUsd,
    runwayDays,
    runwayMonths,
    tsEscalationRatio,
    allowVideoAvatar: mode === "normal" || (mode === "conserve" && !videoShareHigh),
    allowPaidCompute: mode !== "critical",
    allowMinorSafetyReviewJudge: true,
    reasons: [...new Set(reasons)],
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
