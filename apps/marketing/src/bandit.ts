import { RealClock } from "../../../packages/core/src/clock.ts";
import {
  banditDay15NoShowThresholdBps,
  banditMaxStepDeltaBps,
  banditMinStopSamples,
  banditStepDeltaAllowed,
  banditStopKillTriggered,
  shouldLockAgencyReserve,
} from "../../../packages/core/src/generated/marketingPolicy.ts";
import { Rng } from "../../../packages/core/src/rng.ts";
import {
  evaluateCashflowThrottle,
  type CashflowThrottleDecision,
  type CashflowThrottleInput,
} from "../../../packages/network/service/cost.ts";
import { getCityPack } from "./city-registry.ts";
import {
  AGENCY_PAYOUT_HOLDBACK_RATE,
  resolveBanditMaxCpaCents,
  type BanditCpaPhase,
} from "./constants.ts";
import type { DesireLaneId } from "./desire-lanes.ts";
import { evaluateBanditArmEligibility } from "./policy.ts";
import type {
  AppId,
  AttributionEvent,
  BanditArm as StoredBanditArm,
  Campaign,
  Clock,
  MarketingTask,
  RiskDial,
} from "./types.ts";

export type BanditTrack =
  | "street_fliering"
  | "creator_video"
  | "event_activation"
  | "print_qr"
  | "agency_reserve"
  | "bd_venue"
  | "vip_salon"
  | "video_factory"
  | "organic_play"
  | "social_organic"
  | "paid_meta"
  | "paid_tiktok"
  | "paid_google"
  | "cold_email";

class ImmutableValidBanditTracks extends Set<string> {
  constructor(values: Iterable<string>) {
    super();
    for (const value of values) super.add(value);
  }
  add(): this {
    throw new TypeError("VALID_BANDIT_TRACKS is immutable");
  }
  delete(): boolean {
    throw new TypeError("VALID_BANDIT_TRACKS is immutable");
  }
  clear(): void {
    throw new TypeError("VALID_BANDIT_TRACKS is immutable");
  }
}

export const VALID_BANDIT_TRACKS: ReadonlySet<string> = new ImmutableValidBanditTracks([
  "street_fliering",
  "creator_video",
  "event_activation",
  "print_qr",
  "agency_reserve",
  "bd_venue",
  "vip_salon",
  "video_factory",
  "organic_play",
  "social_organic",
  "paid_meta",
  "paid_tiktok",
  "paid_google",
  "cold_email",
]);

export const CANONICAL_TRACK_TO_DESIRE_LANE: Readonly<Record<BanditTrack, DesireLaneId>> = {
  street_fliering: "ideal_friends",
  creator_video: "soulmate_dating",
  event_activation: "ideal_friends",
  print_qr: "money_work",
  agency_reserve: "elite_serendipity",
  bd_venue: "soulmate_dating",
  vip_salon: "elite_serendipity",
  video_factory: "soulmate_dating",
  organic_play: "ideal_friends",
  social_organic: "ideal_friends",
  paid_meta: "soulmate_dating",
  paid_tiktok: "soulmate_dating",
  paid_google: "money_work",
  cold_email: "money_work",
};

export const CANONICAL_GAME_BANDIT_ARMS: readonly string[] = [
  "creator_video",
  "vip_salon",
  "street_fliering",
  "bd_venue",
  "event_activation",
  "video_factory",
  "social_organic",
  "paid_meta",
  "paid_tiktok",
  "paid_google",
  "cold_email",
  "print_qr",
  "agency_reserve",
  "organic_play",
];

export type BanditArmState =
  | "active"
  | "scaled"
  | "paused_low_roi"
  | "auto_killed"
  | "halted_safety";

export interface BanditArm {
  readonly id: string;
  readonly campaignId: string;
  readonly armKey: string;
  readonly label: string;
  readonly track: BanditTrack;
  readonly playCode: string | null;
  readonly city: string;
  readonly appId: AppId;
  readonly desireLane?: string | null;
  readonly alpha: number;
  readonly beta: number;
  readonly decayGamma: number;
  readonly exposures: number;
  readonly verifiedT2Joins: number;
  readonly verifiedT3Matches: number;
  readonly stopCount: number;
  readonly ftcFailCount: number;
  readonly spentCents: number;
  readonly targetCpaCents: number;
  readonly allocatedShareBps: number;
  readonly allocatedCents: number;
  readonly state: BanditArmState;
  readonly killReason: string | null;
  readonly updatedAt: string;
}

export type StoredBanditArmLike = StoredBanditArm & {
  readonly verifiedOutcomes?: number;
  readonly desireLane?: string | null;
  readonly city?: string;
  readonly appId?: AppId;
  readonly targetCpaCents?: number;
};

export function toBanditTrack(track: string): BanditTrack {
  return VALID_BANDIT_TRACKS.has(track) ? (track as BanditTrack) : "organic_play";
}

export function toAllocatorBanditArm(
  arm: StoredBanditArmLike,
  campaign: Pick<
    Campaign,
    "city" | "appId" | "monthlyBudgetCents" | "spentCents" | "reservedCents"
  >,
): BanditArm {
  const allocatedShareBps = Math.max(0, Math.min(10_000, Math.round(arm.weight * 10_000)));
  const remaining = Math.max(
    0,
    campaign.monthlyBudgetCents - campaign.spentCents - campaign.reservedCents,
  );
  const cityPack = getCityPack(arm.city ?? campaign.city);
  const defaultTargetCpa = cityPack?.budgetDefaults.targetCpaCents ?? 858;
  return {
    id: arm.id,
    campaignId: arm.campaignId,
    armKey: arm.armKey,
    label: arm.label,
    track: toBanditTrack(arm.track),
    playCode: null,
    city: arm.city ?? campaign.city,
    appId: arm.appId ?? campaign.appId,
    desireLane: arm.desireLane ?? null,
    alpha: Math.max(0.01, arm.alpha),
    beta: Math.max(0.01, arm.beta),
    decayGamma: 0.92,
    exposures: Math.max(0, arm.totalContacts),
    verifiedT2Joins: Math.max(0, arm.signups),
    verifiedT3Matches: Math.max(0, Math.floor(arm.verifiedOutcomes ?? 0)),
    stopCount: Math.max(0, arm.stopEvents),
    ftcFailCount: 0,
    spentCents: Math.max(0, arm.spendCents),
    targetCpaCents: Math.max(1, Math.round(arm.targetCpaCents ?? defaultTargetCpa)),
    allocatedShareBps,
    allocatedCents: Math.round((remaining * allocatedShareBps) / 10_000),
    state:
      arm.status === "killed"
        ? "auto_killed"
        : arm.status === "paused"
          ? "paused_low_roi"
          : "active",
    killReason: null,
    updatedAt: arm.updatedAt,
  };
}

export interface BanditObservation {
  readonly exposures?: number;
  readonly verifiedT2Joins?: number;
  readonly verifiedT3Matches?: number;
  readonly stopCount?: number;
  readonly ftcFailCount?: number;
  readonly spentCents?: number;
  readonly outcomeMaturityDays?: number;
  readonly sybilQuarantined?: boolean;
}

export interface BanditPolicyParams {
  readonly weeklyDecayGamma: number;
  readonly exploitShareBps: number;
  readonly minExploreReserveBps: number;
  readonly maxArmShareBps: number;
  readonly maxStepDeltaBps: number;
  readonly minExposuresBeforeRoiKill: number;
  readonly minExposuresBeforeStopKill: number;
  readonly maxStopRateForExploit: number;
  readonly hardStopRateKill: number;
  readonly maxCpaMultiplierKill: number;
  readonly cpaPhase?: BanditCpaPhase;
  readonly t3QualityWeight: number;
  readonly day15AgencyNoShowThreshold: number;
  readonly agencyReserveCents: number;
}

export const DEFAULT_BANDIT_POLICY: BanditPolicyParams = {
  weeklyDecayGamma: 0.92,
  exploitShareBps: 7_000,
  minExploreReserveBps: 1_000,
  maxArmShareBps: 6_000,
  maxStepDeltaBps: banditMaxStepDeltaBps,
  minExposuresBeforeRoiKill: 100,
  minExposuresBeforeStopKill: banditMinStopSamples,
  maxStopRateForExploit: 0.03,
  hardStopRateKill: 0.05,
  maxCpaMultiplierKill: 2.5,
  t3QualityWeight: 2.5,
  day15AgencyNoShowThreshold: banditDay15NoShowThresholdBps / 10_000,
  agencyReserveCents: 100_000,
};

export interface BanditRebalanceInput {
  readonly campaignId: string;
  readonly arms: readonly BanditArm[];
  readonly availableCents: number;
  readonly seed: number | string;
  readonly nowIso: string;
  readonly riskDial: RiskDial;
  readonly billingArmed?: boolean;
  readonly weeksElapsed?: number;
  readonly dayOfCampaign?: number;
  readonly directNoShowRate?: number;
  readonly demandMultipliers?: Readonly<Record<string, number>>;
  readonly policy?: Partial<BanditPolicyParams>;
  /**
   * Optional autonomous treasury cashflow throttle input or precomputed decision.
   * When this evaluates to `FREEZE_PAID_GROWTH` (`allowPaidGrowth === false`), paid acquisition
   * spend is hard-frozen at 0 cents while minor safety review judging remains untouched.
   */
  readonly cashflowThrottle?: CashflowThrottleInput | CashflowThrottleDecision;
}

function isCashflowThrottleDecision(
  value: CashflowThrottleInput | CashflowThrottleDecision,
): value is CashflowThrottleDecision {
  return "state" in value && "allowPaidGrowth" in value && "allowMinorSafetyReviewJudge" in value;
}

export function resolveBanditCashflowThrottle(
  input: CashflowThrottleInput | CashflowThrottleDecision,
): CashflowThrottleDecision {
  return isCashflowThrottleDecision(input) ? input : evaluateCashflowThrottle(input);
}

/**
 * Resolves an optional bounded supply-deficit demand multiplier in [0.5, 2.5] for a bandit arm.
 * Returns 1 when no demand multipliers are supplied so baseline allocations stay bit-identical.
 */
export function resolveArmDemandMultiplier(
  arm: Pick<BanditArm, "armKey" | "city" | "appId" | "desireLane" | "track">,
  demandMultipliers?: Readonly<Record<string, number>>,
): number {
  if (!demandMultipliers) return 1;
  const city = arm.city.trim().toLowerCase();
  const lane = arm.desireLane?.trim().toLowerCase() ?? null;
  const app = arm.appId;
  const candidateKeys = [
    arm.armKey,
    ...(lane ? [`${city}:${lane}`, lane] : []),
    `${city}:${app}`,
    `${city}:${arm.track}`,
  ];
  for (const key of candidateKeys) {
    const raw = demandMultipliers[key];
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.max(0.5, Math.min(2.5, raw));
    }
  }
  return 1;
}

export interface BanditArmDecision {
  readonly armId: string;
  readonly armKey: string;
  readonly city?: string;
  readonly desireLane?: string | null;
  readonly track?: BanditTrack;
  readonly previousShareBps: number;
  readonly nextShareBps: number;
  readonly allocatedCents: number;
  readonly sampledPosterior: number;
  readonly efficiencyScore: number;
  readonly observedCpaCents: number | null;
  readonly stopRate: number;
  readonly bucket: "exploit" | "explore" | "reserve" | "killed" | "locked";
  readonly state: BanditArmState;
  readonly killReason: string | null;
}

export interface BanditRebalanceResult {
  readonly campaignId: string;
  readonly seed: number | string;
  readonly rebalancedAt: string;
  readonly availableCents: number;
  readonly totalAllocatedCents: number;
  readonly exploitAllocatedCents: number;
  readonly exploreAllocatedCents: number;
  readonly agencySurgeTriggered: boolean;
  readonly agencyReserveReallocatedTo: string | null;
  readonly cashflowThrottle?: CashflowThrottleDecision;
  readonly paidGrowthFrozen?: boolean;
  readonly arms: readonly BanditArm[];
  readonly decisions: readonly BanditArmDecision[];
}

export function sampleStandardGamma(rng: Rng, shape: number): number {
  if (!Number.isFinite(shape) || shape <= 0) {
    throw new Error(`Gamma shape must be positive finite, got ${shape}`);
  }
  if (shape < 1) {
    const u = Math.max(rng.next(), 1e-12);
    return sampleStandardGamma(rng, shape + 1) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 10_000; i += 1) {
    let x: number;
    let v: number;
    do {
      x = rng.normal(0, 1);
      v = 1 + c * x;
    } while (v <= 0);
    const v3 = v * v * v;
    const u = Math.max(rng.next(), 1e-12);
    const x2 = x * x;
    if (u < 1 - 0.0331 * x2 * x2) {
      return d * v3;
    }
    if (Math.log(u) < 0.5 * x2 + d * (1 - v3 + Math.log(v3))) {
      return d * v3;
    }
  }
  return d;
}

export function sampleBeta(rng: Rng, alpha: number, beta: number): number {
  const safeAlpha = Math.max(1e-3, alpha);
  const safeBeta = Math.max(1e-3, beta);
  const g1 = sampleStandardGamma(rng, safeAlpha);
  const g2 = sampleStandardGamma(rng, safeBeta);
  const sum = g1 + g2;
  if (!Number.isFinite(sum) || sum <= 0) {
    return safeAlpha / (safeAlpha + safeBeta);
  }
  return Math.max(0, Math.min(1, g1 / sum));
}

export function observedCpaCents(arm: Pick<BanditArm, "spentCents" | "verifiedT2Joins">): number | null {
  if (arm.verifiedT2Joins <= 0) return null;
  return Math.round(arm.spentCents / arm.verifiedT2Joins);
}

export function observedStopRate(arm: Pick<BanditArm, "stopCount" | "exposures">): number {
  if (arm.exposures <= 0) return 0;
  return arm.stopCount / arm.exposures;
}

/**
 * 95% Wilson score lower confidence bound for a binomial proportion (STOP rate).
 * Prevents small-sample noise (e.g. 3 STOPs in 50 texts) from killing a healthy arm,
 * while deterministically flagging statistically clear spikes (> 5% LCB).
 */
export function wilsonLowerConfidenceBound(
  successes: number,
  trials: number,
  z = 1.959963984540054,
): number {
  if (
    !Number.isFinite(successes) ||
    !Number.isFinite(trials) ||
    !Number.isFinite(z) ||
    z < 0 ||
    trials <= 0 ||
    successes <= 0
  ) {
    return 0;
  }
  const k = Math.min(successes, trials);
  const p = k / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = p + z2 / (2 * trials);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials);
  return Math.max(0, (center - margin) / denom);
}

export interface AgencyHoldbackReleaseInput {
  readonly grossPayoutCents: number;
  readonly dayOfCampaign: number;
  readonly directNoShowRate: number;
  readonly holdbackRate?: number;
}

export interface AgencyHoldbackReleaseResult {
  readonly holdbackLocked: boolean;
  readonly immediatePayableCents: number;
  readonly heldBackCents: number;
  readonly releasedCents: number;
}

export function computeAgencyHoldbackRelease(
  input: AgencyHoldbackReleaseInput,
): AgencyHoldbackReleaseResult {
  const gross = Number.isFinite(input.grossPayoutCents)
    ? Math.max(0, Math.floor(input.grossPayoutCents))
    : 0;
  const rawRate = input.holdbackRate ?? AGENCY_PAYOUT_HOLDBACK_RATE;
  const rate = Number.isFinite(rawRate)
    ? Math.max(0, Math.min(1, rawRate))
    : AGENCY_PAYOUT_HOLDBACK_RATE;
  const invalidRetentionInputs =
    !Number.isFinite(input.dayOfCampaign) ||
    !Number.isFinite(input.directNoShowRate) ||
    input.directNoShowRate < 0;
  const holdbackLocked = invalidRetentionInputs
    ? true
    : shouldLockAgencyReserve(
        Math.floor(input.dayOfCampaign),
        Math.round(input.directNoShowRate * 10_000),
        true,
      );
  if (holdbackLocked) {
    const immediatePayableCents = Math.floor(gross * (1 - rate));
    return {
      holdbackLocked: true,
      immediatePayableCents,
      heldBackCents: gross - immediatePayableCents,
      releasedCents: 0,
    };
  }
  return {
    holdbackLocked: false,
    immediatePayableCents: gross,
    heldBackCents: 0,
    releasedCents: gross,
  };
}

export function applyWeeklyDecay(
  arm: BanditArm,
  weeksElapsed = 1,
  gammaOverride?: number,
): BanditArm {
  if (!Number.isFinite(weeksElapsed) || weeksElapsed <= 0) {
    return { ...arm };
  }
  const gamma = gammaOverride ?? arm.decayGamma;
  const factor = Math.pow(Math.max(0.01, Math.min(1, gamma)), weeksElapsed);
  const nextAlpha = Math.max(1, Number((1 + (arm.alpha - 1) * factor).toFixed(4)));
  const nextBeta = Math.max(1, Number((1 + (arm.beta - 1) * factor).toFixed(4)));
  return {
    ...arm,
    alpha: nextAlpha,
    beta: nextBeta,
  };
}

export function evaluateArmKillRules(
  arm: BanditArm,
  policy: BanditPolicyParams = DEFAULT_BANDIT_POLICY,
  activeHealthyCount = 2,
): { state: BanditArmState; killReason: string | null } {
  if (arm.ftcFailCount > 0) {
    return {
      state: "halted_safety",
      killReason: `ftc_disclosure_failure (${arm.ftcFailCount})`,
    };
  }

  const stopRate = observedStopRate(arm);
  const maxStopRateBps = Math.round(policy.hardStopRateKill * 10_000);
  const maxAllowedCpa = policy.cpaPhase
    ? resolveBanditMaxCpaCents(policy.cpaPhase)
    : Math.round(arm.targetCpaCents * policy.maxCpaMultiplierKill);

  const metricsEligibility = evaluateBanditArmEligibility({
    cpaCents: 0,
    maxCpaCents: maxAllowedCpa,
    stopRateBps: 0,
    maxStopRateBps,
  });
  const countsValid =
    Number.isSafeInteger(arm.exposures) &&
    arm.exposures >= 0 &&
    Number.isSafeInteger(arm.stopCount) &&
    arm.stopCount >= 0 &&
    Number.isSafeInteger(policy.minExposuresBeforeStopKill) &&
    policy.minExposuresBeforeStopKill >= 0;

  if (!metricsEligibility.eligible || !countsValid || !Number.isFinite(stopRate) || stopRate < 0) {
    return {
      state: "halted_safety",
      killReason: "invalid_bandit_metrics",
    };
  }

  const wilsonLcb = wilsonLowerConfidenceBound(arm.stopCount, arm.exposures);
  const wilsonLcbExceedsCeiling = wilsonLcb > policy.hardStopRateKill;
  const stopKillTriggered = banditStopKillTriggered(
    arm.exposures,
    arm.stopCount,
    maxStopRateBps,
    policy.minExposuresBeforeStopKill,
    wilsonLcbExceedsCeiling,
  );
  if (stopKillTriggered) {
    return {
      state: "halted_safety",
      killReason: wilsonLcbExceedsCeiling
        ? `stop_rate_wilson_lcb_exceeded (${arm.stopCount}/${arm.exposures} contacts, wilsonLcb=${(wilsonLcb * 100).toFixed(2)}%, limit ${maxStopRateBps} bps)`
        : `stop_rate_exceeded (${arm.stopCount}/${arm.exposures} contacts, limit ${maxStopRateBps} bps)`,
    };
  }

  if (
    arm.exposures >= policy.minExposuresBeforeRoiKill &&
    activeHealthyCount > 1
  ) {
    const joins = arm.verifiedT2Joins;
    const cpaForEligibility = joins > 0 ? Math.ceil(arm.spentCents / joins) : arm.spentCents;
    const cpaEligibility = evaluateBanditArmEligibility({
      cpaCents: cpaForEligibility,
      maxCpaCents: maxAllowedCpa,
      stopRateBps: 0,
      maxStopRateBps,
    });
    if (!cpaEligibility.eligible) {
      return {
        state: "auto_killed",
        killReason:
          joins > 0
            ? `cpa_exceeded_2_5x_target (${arm.spentCents}c across ${joins} joins, limit ${maxAllowedCpa}c per join)`
            : `zero_joins_after_${arm.exposures}_exposures_and_${arm.spentCents}c_spend`,
      };
    }
  }

  if (arm.state === "halted_safety" || arm.state === "auto_killed") {
    return { state: arm.state, killReason: arm.killReason };
  }
  return { state: arm.state, killReason: null };
}

export function recordBanditObservation(
  arm: BanditArm,
  obs: BanditObservation,
  updatedAtIso: string,
  policy: BanditPolicyParams = DEFAULT_BANDIT_POLICY,
  activeHealthyCount = 2,
): BanditArm {
  const finiteNonNegInt = (v: number | undefined): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;

  const addExposures = finiteNonNegInt(obs.exposures);
  const rewardEligible =
    obs.sybilQuarantined !== true &&
    (obs.outcomeMaturityDays === undefined ||
      (Number.isFinite(obs.outcomeMaturityDays) && obs.outcomeMaturityDays >= 14));
  const addT2 = rewardEligible ? finiteNonNegInt(obs.verifiedT2Joins) : 0;
  const addT3 = rewardEligible ? finiteNonNegInt(obs.verifiedT3Matches) : 0;
  const addStops = finiteNonNegInt(obs.stopCount);
  const addFtcFails = finiteNonNegInt(obs.ftcFailCount);
  const addSpend = finiteNonNegInt(obs.spentCents);

  const nextAlpha = Number((arm.alpha + addT2 + addT3 * policy.t3QualityWeight).toFixed(4));
  // Defer Beta failure updates whenever an observation is immature (< D14) or Sybil-quarantined,
  // so withheld joins are never miscounted as failures that bias the arm's posterior downward.
  const failures = rewardEligible ? Math.max(0, addExposures - addT2) : 0;
  const nextBeta = Number((arm.beta + failures).toFixed(4));

  const updated: BanditArm = {
    ...arm,
    alpha: nextAlpha,
    beta: nextBeta,
    exposures: arm.exposures + addExposures,
    verifiedT2Joins: arm.verifiedT2Joins + addT2,
    verifiedT3Matches: arm.verifiedT3Matches + addT3,
    stopCount: arm.stopCount + addStops,
    ftcFailCount: arm.ftcFailCount + addFtcFails,
    spentCents: arm.spentCents + addSpend,
    updatedAt: updatedAtIso,
  };

  const verdict = evaluateArmKillRules(updated, policy, activeHealthyCount);
  const killed = verdict.state === "halted_safety" || verdict.state === "auto_killed";

  return {
    ...updated,
    state: verdict.state,
    killReason: verdict.killReason,
    allocatedShareBps: killed ? 0 : updated.allocatedShareBps,
    allocatedCents: killed ? 0 : updated.allocatedCents,
  };
}

function distributeLargestRemainder(
  total: number,
  weights: ReadonlyArray<{ readonly key: string; readonly weight: number }>,
): Map<string, number> {
  const out = new Map<string, number>();
  if (total <= 0 || weights.length === 0) {
    for (const w of weights) out.set(w.key, 0);
    return out;
  }
  const positiveSum = weights.reduce((s, w) => s + Math.max(0, w.weight), 0);
  if (positiveSum <= 0) {
    const base = Math.floor(total / weights.length);
    let rem = total - base * weights.length;
    for (const w of weights) {
      const extra = rem > 0 ? 1 : 0;
      if (rem > 0) rem -= 1;
      out.set(w.key, base + extra);
    }
    return out;
  }

  const parts = weights.map((w) => {
    const exact = (Math.max(0, w.weight) / positiveSum) * total;
    const floor = Math.floor(exact);
    return { key: w.key, floor, frac: exact - floor };
  });

  let remainder = total - parts.reduce((s, p) => s + p.floor, 0);
  const byFrac = [...parts].sort((a, b) => {
    if (b.frac !== a.frac) return b.frac - a.frac;
    return a.key.localeCompare(b.key);
  });

  for (const p of parts) out.set(p.key, p.floor);
  for (let i = 0; i < byFrac.length && remainder > 0; i += 1) {
    const target = byFrac[i];
    if (!target) break;
    out.set(target.key, (out.get(target.key) ?? 0) + 1);
    remainder -= 1;
  }
  return out;
}

export function createDefaultCityBanditArms(
  campaignId: string,
  city: string,
  updatedAtIso: string,
): BanditArm[] {
  const code = city.trim().toLowerCase() || "nyc";
  const cityPack = getCityPack(code);
  const cityCode = cityPack?.code ?? code;
  const upper = cityCode.toUpperCase();
  const cityTag = cityCode === "nyc" ? "NYC" : (cityPack?.label ?? upper);
  const totalBudget = cityPack?.defaultMonthlyBudgetCents ?? 1_000_000;
  const alloc = (bps: number) => Math.round((totalBudget * bps) / 10_000);

  return [
    {
      id: `${campaignId}:street_fliering`,
      campaignId,
      armKey: "street_fliering",
      label: cityCode === "nyc" ? "Direct Street Teams (CL + RentAHuman)" : `Direct Street Teams (${upper})`,
      track: "street_fliering",
      playCode: `${upper}-TRACK-A`,
      city: cityCode,
      appId: "all",
      desireLane: CANONICAL_TRACK_TO_DESIRE_LANE.street_fliering,
      alpha: 2,
      beta: 8,
      decayGamma: 0.92,
      exposures: 0,
      verifiedT2Joins: 0,
      verifiedT3Matches: 0,
      stopCount: 0,
      ftcFailCount: 0,
      spentCents: 0,
      targetCpaCents: 711,
      allocatedShareBps: 3_200,
      allocatedCents: alloc(3_200),
      state: "active",
      killReason: null,
      updatedAt: updatedAtIso,
    },
    {
      id: `${campaignId}:creator_video`,
      campaignId,
      armKey: "creator_video",
      label: "Street-Interview Creators (YT/TT/IG)",
      track: "creator_video",
      playCode: `${upper}-TRACK-B`,
      city: cityCode,
      appId: "slop",
      desireLane: CANONICAL_TRACK_TO_DESIRE_LANE.creator_video,
      alpha: 2,
      beta: 8,
      decayGamma: 0.92,
      exposures: 0,
      verifiedT2Joins: 0,
      verifiedT3Matches: 0,
      stopCount: 0,
      ftcFailCount: 0,
      spentCents: 0,
      targetCpaCents: 759,
      allocatedShareBps: 3_300,
      allocatedCents: alloc(3_300),
      state: "active",
      killReason: null,
      updatedAt: updatedAtIso,
    },
    {
      id: `${campaignId}:event_activation`,
      campaignId,
      armKey: "event_activation",
      label: `${cityTag} Event & Venue Activators`,
      track: "event_activation",
      playCode: `${upper}-TRACK-C`,
      city: cityCode,
      appId: "friends",
      desireLane: CANONICAL_TRACK_TO_DESIRE_LANE.event_activation,
      alpha: 2,
      beta: 8,
      decayGamma: 0.92,
      exposures: 0,
      verifiedT2Joins: 0,
      verifiedT3Matches: 0,
      stopCount: 0,
      ftcFailCount: 0,
      spentCents: 0,
      targetCpaCents: 895,
      allocatedShareBps: 1_700,
      allocatedCents: alloc(1_700),
      state: "active",
      killReason: null,
      updatedAt: updatedAtIso,
    },
    {
      id: `${campaignId}:print_qr`,
      campaignId,
      armKey: "print_qr",
      label: "Serialized 4x6 QR Flier Print",
      track: "print_qr",
      playCode: `${upper}-TRACK-D`,
      city: cityCode,
      appId: "all",
      desireLane: CANONICAL_TRACK_TO_DESIRE_LANE.print_qr,
      alpha: 2,
      beta: 8,
      decayGamma: 0.92,
      exposures: 0,
      verifiedT2Joins: 0,
      verifiedT3Matches: 0,
      stopCount: 0,
      ftcFailCount: 0,
      spentCents: 0,
      targetCpaCents: 858,
      allocatedShareBps: 800,
      allocatedCents: alloc(800),
      state: "active",
      killReason: null,
      updatedAt: updatedAtIso,
    },
    {
      id: `${campaignId}:agency_reserve`,
      campaignId,
      armKey: "agency_reserve",
      label: `W-2 ${cityTag} Agency Surge Reserve`,
      track: "agency_reserve",
      playCode: `${upper}-TRACK-E`,
      city: cityCode,
      appId: "all",
      desireLane: CANONICAL_TRACK_TO_DESIRE_LANE.agency_reserve,
      alpha: 1,
      beta: 4,
      decayGamma: 0.92,
      exposures: 0,
      verifiedT2Joins: 0,
      verifiedT3Matches: 0,
      stopCount: 0,
      ftcFailCount: 0,
      spentCents: 0,
      targetCpaCents: 1_111,
      allocatedShareBps: 1_000,
      allocatedCents: alloc(1_000),
      state: "active",
      killReason: null,
      updatedAt: updatedAtIso,
    },
  ];
}

export const createDefaultBanditArms = createDefaultCityBanditArms;

export function createDefaultNycBanditArms(
  campaignId: string,
  updatedAtIso: string,
): BanditArm[] {
  return createDefaultCityBanditArms(campaignId, "nyc", updatedAtIso);
}

export function computeBanditAllocations(
  input: BanditRebalanceInput,
): BanditRebalanceResult {
  const policy: BanditPolicyParams = {
    ...DEFAULT_BANDIT_POLICY,
    ...input.policy,
  };
  const throttleDecision = input.cashflowThrottle
    ? resolveBanditCashflowThrottle(input.cashflowThrottle)
    : undefined;
  const paidGrowthFrozen = throttleDecision ? !throttleDecision.allowPaidGrowth : false;
  const rawAvailableCents = Math.max(0, Math.floor(input.availableCents));
  const safeAvailableCents = throttleDecision
    ? paidGrowthFrozen
      ? 0
      : Math.max(0, Math.floor(rawAvailableCents * throttleDecision.paidGrowthMultiplier))
    : rawAvailableCents;
  const rootRng = new Rng(input.seed).fork("bandit", input.campaignId);

  if (input.riskDial === "lockdown" || paidGrowthFrozen || safeAvailableCents === 0) {
    const lockedArms: BanditArm[] = input.arms.map((arm) => ({
      ...arm,
      allocatedShareBps: 0,
      allocatedCents: 0,
      updatedAt: input.nowIso,
    }));
    const lockReason =
      input.riskDial === "lockdown"
        ? "campaign_lockdown"
        : paidGrowthFrozen
          ? "cashflow_throttle_freeze_paid_growth"
          : null;
    const decisions: BanditArmDecision[] = input.arms.map((origArm) => ({
      armId: origArm.id,
      armKey: origArm.armKey,
      city: origArm.city,
      desireLane: origArm.desireLane ?? null,
      track: origArm.track,
      previousShareBps: origArm.allocatedShareBps,
      nextShareBps: 0,
      allocatedCents: 0,
      sampledPosterior: 0,
      efficiencyScore: 0,
      observedCpaCents: observedCpaCents(origArm),
      stopRate: observedStopRate(origArm),
      bucket: "locked",
      state: origArm.state,
      killReason: lockReason ?? origArm.killReason,
    }));
    return {
      campaignId: input.campaignId,
      seed: input.seed,
      rebalancedAt: input.nowIso,
      availableCents: safeAvailableCents,
      totalAllocatedCents: 0,
      exploitAllocatedCents: 0,
      exploreAllocatedCents: 0,
      agencySurgeTriggered: false,
      agencyReserveReallocatedTo: null,
      ...(throttleDecision ? { cashflowThrottle: throttleDecision, paidGrowthFrozen } : {}),
      arms: lockedArms,
      decisions,
    };
  }

  const weeksElapsed = input.weeksElapsed ?? 0;
  const decayedArms = input.arms.map((arm) =>
    weeksElapsed > 0 ? applyWeeklyDecay(arm, weeksElapsed, policy.weeklyDecayGamma) : { ...arm },
  );

  let remainingHealthy = decayedArms.filter(
    (a) => a.state !== "halted_safety" && a.state !== "auto_killed",
  ).length;

  const evaluated = decayedArms.map((arm) => {
    const verdict = evaluateArmKillRules(arm, policy, remainingHealthy);
    if (
      (verdict.state === "auto_killed" || verdict.state === "halted_safety") &&
      arm.state !== "auto_killed" &&
      arm.state !== "halted_safety"
    ) {
      remainingHealthy = Math.max(0, remainingHealthy - 1);
    }
    return {
      ...arm,
      state: verdict.state,
      killReason: verdict.killReason,
    };
  });

  const dayOfCampaign = input.dayOfCampaign ?? 1;
  const directNoShowRate = input.directNoShowRate ?? 0;
  const agencyArm = evaluated.find((a) => a.track === "agency_reserve");
  const agencyAlive =
    agencyArm !== undefined &&
    agencyArm.state !== "halted_safety" &&
    agencyArm.state !== "auto_killed";

  let agencyLockedCents = 0;
  let agencyReallocatedSliceCents = 0;
  let agencySurgeTriggered = false;
  let agencyReserveReallocatedTo: string | null = null;

  if (agencyAlive && agencyArm) {
    const reserveSlice = Math.min(policy.agencyReserveCents, safeAvailableCents);
    const directNoShowBps = Math.round(directNoShowRate * 10_000);
    const customThreshold = Math.round(policy.day15AgencyNoShowThreshold * 10_000);
    const lockReserve =
      customThreshold === banditDay15NoShowThresholdBps
        ? shouldLockAgencyReserve(dayOfCampaign, directNoShowBps, agencyAlive)
        : dayOfCampaign < 15 || directNoShowRate > policy.day15AgencyNoShowThreshold;
    if (lockReserve) {
      agencyLockedCents = reserveSlice;
      if (dayOfCampaign >= 15) {
        agencySurgeTriggered = true;
      }
    } else {
      agencyLockedCents = 0;
      agencyReallocatedSliceCents = reserveSlice;
    }
  }

  const sampledByKey = new Map<
    string,
    { posterior: number; efficiency: number; cpa: number | null; stopRate: number }
  >();

  for (const arm of evaluated) {
    const armRng = rootRng.fork(arm.city, arm.desireLane ?? "all", arm.track, arm.armKey);
    const posterior = sampleBeta(armRng, arm.alpha, arm.beta);
    const cpa = observedCpaCents(arm);
    const unitCostUsd = Math.max(0.5, (cpa ?? arm.targetCpaCents) / 100);
    const qualityRatio =
      arm.verifiedT2Joins > 0
        ? 1 + (arm.verifiedT3Matches * (policy.t3QualityWeight - 1)) / arm.verifiedT2Joins
        : arm.verifiedT3Matches > 0
          ? policy.t3QualityWeight
          : 1;
    const demandMultiplier = resolveArmDemandMultiplier(arm, input.demandMultipliers);
    const efficiency = (posterior * qualityRatio * demandMultiplier) / unitCostUsd;
    sampledByKey.set(arm.armKey, {
      posterior,
      efficiency,
      cpa,
      stopRate: observedStopRate(arm),
    });
  }

  const activeVariableArms = evaluated.filter(
    (a) =>
      a.state !== "halted_safety" &&
      a.state !== "auto_killed" &&
      a.track !== "agency_reserve",
  );

  if (agencyAlive && dayOfCampaign >= 15 && !agencySurgeTriggered && activeVariableArms.length > 0) {
    const lowestCpaWinner = [...activeVariableArms].sort((a, b) => {
      const ca = observedCpaCents(a) ?? a.targetCpaCents;
      const cb = observedCpaCents(b) ?? b.targetCpaCents;
      if (ca !== cb) return ca - cb;
      return a.armKey.localeCompare(b.armKey);
    })[0];
    agencyReserveReallocatedTo = lowestCpaWinner?.armKey ?? null;
  } else {
    agencyReallocatedSliceCents = 0;
  }

  const variablePoolCents = Math.max(
    0,
    safeAvailableCents - agencyLockedCents - agencyReallocatedSliceCents,
  );

  const exploitCandidates = activeVariableArms.filter((a) => {
    const stats = sampledByKey.get(a.armKey);
    if (!stats) return false;
    return stats.stopRate < policy.maxStopRateForExploit;
  });

  const exploreCandidates = activeVariableArms.filter(
    (a) => a.exposures < policy.minExposuresBeforeRoiKill,
  );

  const effectiveExploitShare =
    exploreCandidates.length === 0
      ? 10_000 - policy.minExploreReserveBps
      : exploitCandidates.length === 0
        ? 0
        : policy.exploitShareBps;

  const exploitPoolCents = Math.floor((variablePoolCents * effectiveExploitShare) / 10_000);
  const explorePoolCents = variablePoolCents - exploitPoolCents;

  const exploitWeights = (exploitCandidates.length > 0 ? exploitCandidates : activeVariableArms).map(
    (a) => ({
      key: a.armKey,
      weight: sampledByKey.get(a.armKey)?.efficiency ?? 1,
    }),
  );

  const explorePoolTargets =
    exploreCandidates.length > 0 ? exploreCandidates : activeVariableArms;
  const exploreWeights = explorePoolTargets.map((a) => ({
    key: a.armKey,
    weight: 1 / Math.sqrt(a.exposures + 1),
  }));

  const exploitDist = distributeLargestRemainder(exploitPoolCents, exploitWeights);
  const exploreDist = distributeLargestRemainder(explorePoolCents, exploreWeights);

  const rawCents = new Map<string, number>();
  for (const arm of evaluated) {
    if (arm.state === "halted_safety" || arm.state === "auto_killed") {
      rawCents.set(arm.armKey, 0);
    } else if (arm.track === "agency_reserve") {
      rawCents.set(arm.armKey, agencyLockedCents);
    } else {
      const reallocatedBonus =
        agencyReserveReallocatedTo === arm.armKey ? agencyReallocatedSliceCents : 0;
      rawCents.set(
        arm.armKey,
        (exploitDist.get(arm.armKey) ?? 0) + (exploreDist.get(arm.armKey) ?? 0) + reallocatedBonus,
      );
    }
  }

  const maxPerArmCents = Math.floor((safeAvailableCents * policy.maxArmShareBps) / 10_000);
  const prevVarShareSum = activeVariableArms.reduce((s, a) => s + Math.max(0, a.allocatedShareBps), 0);
  const enforceStepClamp =
    activeVariableArms.length >= 2 &&
    policy.maxStepDeltaBps > 0 &&
    policy.maxStepDeltaBps < 10_000 &&
    prevVarShareSum > 0;

  const armUpperBound = (arm: BanditArm): number => {
    if (!enforceStepClamp || arm.allocatedShareBps <= 0) return maxPerArmCents;
    const stepMax = Math.floor(
      (safeAvailableCents * Math.min(policy.maxArmShareBps, arm.allocatedShareBps + policy.maxStepDeltaBps)) /
        10_000,
    );
    return Math.min(maxPerArmCents, stepMax);
  };
  const armLowerBound = (arm: BanditArm): number => {
    if (!enforceStepClamp || arm.allocatedShareBps <= 0) return 0;
    return Math.floor(
      (safeAvailableCents * Math.max(0, arm.allocatedShareBps - policy.maxStepDeltaBps)) / 10_000,
    );
  };

  if (activeVariableArms.length >= 2) {
    const targetVarTotal = Math.max(0, safeAvailableCents - agencyLockedCents);
    const minTotal = activeVariableArms.reduce((s, a) => s + armLowerBound(a), 0);
    const maxTotal = activeVariableArms.reduce((s, a) => s + armUpperBound(a), 0);
    const boundsFeasible = minTotal <= targetVarTotal && maxTotal >= targetVarTotal;

    if (boundsFeasible) {
      for (const arm of activeVariableArms) {
        const cur = rawCents.get(arm.armKey) ?? 0;
        const curShareBps = safeAvailableCents > 0 ? Math.round((cur / safeAvailableCents) * 10_000) : 0;
        const nextCents =
          arm.allocatedShareBps > 0 &&
          !banditStepDeltaAllowed(arm.allocatedShareBps, curShareBps, policy.maxStepDeltaBps)
            ? Math.max(armLowerBound(arm), Math.min(armUpperBound(arm), cur))
            : Math.min(maxPerArmCents, cur);
        rawCents.set(arm.armKey, nextCents);
      }
      for (let iter = 0; iter < activeVariableArms.length + 2; iter += 1) {
        const currentTotal = activeVariableArms.reduce((s, a) => s + (rawCents.get(a.armKey) ?? 0), 0);
        const diff = targetVarTotal - currentTotal;
        if (diff === 0) break;
        if (diff > 0) {
          const roomArms = activeVariableArms.filter(
            (a) => (rawCents.get(a.armKey) ?? 0) < armUpperBound(a),
          );
          if (roomArms.length === 0) break;
          const extra = distributeLargestRemainder(
            diff,
            roomArms.map((a) => ({
              key: a.armKey,
              weight: armUpperBound(a) - (rawCents.get(a.armKey) ?? 0),
            })),
          );
          for (const arm of roomArms) {
            rawCents.set(
              arm.armKey,
              Math.min(armUpperBound(arm), (rawCents.get(arm.armKey) ?? 0) + (extra.get(arm.armKey) ?? 0)),
            );
          }
        } else {
          const shrinkArms = activeVariableArms.filter(
            (a) => (rawCents.get(a.armKey) ?? 0) > armLowerBound(a),
          );
          if (shrinkArms.length === 0) break;
          const cut = distributeLargestRemainder(
            -diff,
            shrinkArms.map((a) => ({
              key: a.armKey,
              weight: (rawCents.get(a.armKey) ?? 0) - armLowerBound(a),
            })),
          );
          for (const arm of shrinkArms) {
            rawCents.set(
              arm.armKey,
              Math.max(armLowerBound(arm), (rawCents.get(arm.armKey) ?? 0) - (cut.get(arm.armKey) ?? 0)),
            );
          }
        }
      }
    } else {
      for (let iter = 0; iter < activeVariableArms.length + 2; iter += 1) {
        let overflow = 0;
        for (const arm of activeVariableArms) {
          const current = rawCents.get(arm.armKey) ?? 0;
          if (current > maxPerArmCents) {
            overflow += current - maxPerArmCents;
            rawCents.set(arm.armKey, maxPerArmCents);
          }
        }
        if (overflow <= 0) break;
        const underCap = activeVariableArms.filter(
          (a) => (rawCents.get(a.armKey) ?? 0) < maxPerArmCents,
        );
        if (underCap.length === 0) break;
        const extraDist = distributeLargestRemainder(
          overflow,
          underCap.map((a) => ({
            key: a.armKey,
            weight: maxPerArmCents - (rawCents.get(a.armKey) ?? 0),
          })),
        );
        for (const arm of underCap) {
          rawCents.set(
            arm.armKey,
            Math.min(maxPerArmCents, (rawCents.get(arm.armKey) ?? 0) + (extraDist.get(arm.armKey) ?? 0)),
          );
        }
      }
    }
  }

  const totalAllocatedCents = Array.from(rawCents.values()).reduce((s, v) => s + v, 0);
  const topExploitKey = [...exploitWeights].sort((a, b) => b.weight - a.weight)[0]?.key ?? null;

  const updatedArms: BanditArm[] = [];
  const decisions: BanditArmDecision[] = [];

  for (const arm of evaluated) {
    const allocatedCents = rawCents.get(arm.armKey) ?? 0;
    const nextShareBps =
      safeAvailableCents > 0 ? Math.round((allocatedCents / safeAvailableCents) * 10_000) : 0;
    const stats = sampledByKey.get(arm.armKey) ?? {
      posterior: 0,
      efficiency: 0,
      cpa: observedCpaCents(arm),
      stopRate: observedStopRate(arm),
    };

    const isKilled = arm.state === "halted_safety" || arm.state === "auto_killed";
    const nextState: BanditArmState = isKilled
      ? arm.state
      : arm.armKey === topExploitKey && arm.exposures >= policy.minExposuresBeforeStopKill
        ? "scaled"
        : arm.track === "agency_reserve" && agencyLockedCents === 0
          ? "paused_low_roi"
          : "active";

    const bucket: BanditArmDecision["bucket"] = isKilled
      ? "killed"
      : arm.track === "agency_reserve"
        ? "reserve"
        : (exploitDist.get(arm.armKey) ?? 0) >= (exploreDist.get(arm.armKey) ?? 0)
          ? "exploit"
          : "explore";

    updatedArms.push({
      ...arm,
      allocatedShareBps: nextShareBps,
      allocatedCents,
      state: nextState,
      updatedAt: input.nowIso,
    });

    decisions.push({
      armId: arm.id,
      armKey: arm.armKey,
      city: arm.city,
      desireLane: arm.desireLane ?? null,
      track: arm.track,
      previousShareBps: arm.allocatedShareBps,
      nextShareBps,
      allocatedCents,
      sampledPosterior: Number(stats.posterior.toFixed(4)),
      efficiencyScore: Number(stats.efficiency.toFixed(4)),
      observedCpaCents: stats.cpa,
      stopRate: Number(stats.stopRate.toFixed(4)),
      bucket,
      state: nextState,
      killReason: arm.killReason,
    });
  }

  return {
    campaignId: input.campaignId,
    seed: input.seed,
    rebalancedAt: input.nowIso,
    availableCents: safeAvailableCents,
    totalAllocatedCents,
    exploitAllocatedCents: exploitPoolCents,
    exploreAllocatedCents: explorePoolCents,
    agencySurgeTriggered,
    agencyReserveReallocatedTo,
    ...(throttleDecision ? { cashflowThrottle: throttleDecision, paidGrowthFrozen } : {}),
    arms: updatedArms,
    decisions,
  };
}

export interface BanditAttributionStore {
  getCampaign(id: string): Promise<Campaign | null>;
  listBanditArms(
    filter?: string | { campaignId?: string; limit?: number },
  ): Promise<StoredBanditArm[]>;
  upsertBanditArm(
    input: Omit<StoredBanditArm, "id" | "updatedAt"> & { id?: string },
  ): Promise<StoredBanditArm>;
  applyBanditObservationAtomic?(
    campaignId: string,
    computeUpdate: (
      arms: StoredBanditArm[],
    ) => (Omit<StoredBanditArm, "id" | "updatedAt"> & { id?: string }) | null,
  ): Promise<StoredBanditArm | null>;
  getTask?(id: string): Promise<MarketingTask | null>;
}

const EXPOSURE_EVENT_KINDS = new Set<AttributionEvent["eventKind"]>([
  "qr_scan",
  "site_visit",
  "link_click",
  "signup_started",
  "video_view",
  "outreach_sent",
  "cta_triggered",
]);

const T2_JOIN_EVENT_KINDS = new Set<AttributionEvent["eventKind"]>([
  "signup_verified_adult",
  "onboarding_completed",
]);

const T3_MATCH_EVENT_KINDS = new Set<AttributionEvent["eventKind"]>([
  "first_match_accepted",
  "irl_meeting_confirmed",
  "second_meetup_retained",
  "intro_or_hire_unlocked",
  "t3_match_verified",
  "first_proposal_received",
]);

function inferTrackFromQrCode(qrBatchCode: string | null | undefined): BanditTrack | null {
  if (!qrBatchCode) return null;
  const upper = qrBatchCode.trim().toUpperCase();
  if (upper.startsWith("CR-")) return "creator_video";
  if (upper.startsWith("EVT-")) return "event_activation";
  if (upper.startsWith("BD-") || upper.startsWith("COAST-")) return "bd_venue";
  if (upper.includes("PRINT")) return "print_qr";
  if (upper.startsWith("RAH-")) return "street_fliering";
  return "street_fliering";
}

function inferTrackFromTaskKind(kind: MarketingTask["taskKind"]): BanditTrack {
  if (kind === "creator_video") return "creator_video";
  if (kind === "event_activation") return "event_activation";
  if (kind === "print_order") return "print_qr";
  if (kind === "agency_booking") return "agency_reserve";
  if (kind === "street_fliering") return "street_fliering";
  return "organic_play";
}

export interface ResolveBanditArmHint {
  readonly armId?: string | null;
  readonly channel?: string | null;
  readonly taskKind?: string | null;
  readonly qrBatchCode?: string | null;
  readonly desireLane?: string | null;
  readonly appId?: AppId | null;
}

function inferTrackFromChannel(channel: string | null | undefined): BanditTrack | null {
  const c = channel?.trim().toLowerCase() ?? "";
  if (!c) return null;
  if (c === "email" || c === "gmail" || c === "cold_email") return "cold_email";
  if (c === "tiktok" || c === "instagram" || c === "youtube" || c === "youtube_shorts") return "creator_video";
  if (c === "x" || c === "reddit" || c === "discord" || c === "linkedin") return "social_organic";
  if (c === "luma" || c === "meetup" || c === "eventbrite" || c === "partiful") return "event_activation";
  if (c === "venue" || c === "bd") return "bd_venue";
  if (c === "vip" || c === "salon") return "vip_salon";
  if (c === "street" || c === "flyer" || c === "rentahuman") return "street_fliering";
  if (c === "sms" || c === "blooio") return "organic_play";
  return null;
}

export function resolveBanditArmForChannel(
  storedArms: readonly StoredBanditArm[],
  hint: ResolveBanditArmHint,
): StoredBanditArm | null {
  if (storedArms.length === 0) return null;
  if (hint.armId) {
    const exact = storedArms.find((a) => a.id === hint.armId || a.armKey === hint.armId);
    if (exact) return exact;
  }
  if (hint.taskKind) {
    const track = inferTrackFromTaskKind(hint.taskKind as MarketingTask["taskKind"]);
    const byTask = storedArms.find((a) => a.track === track && a.status !== "killed");
    if (byTask) return byTask;
  }
  if (hint.qrBatchCode) {
    const track = inferTrackFromQrCode(hint.qrBatchCode);
    if (track) {
      const byQr =
        storedArms.find((a) => a.track === track && a.status !== "killed") ??
        (track === "bd_venue"
          ? storedArms.find((a) => a.track === "event_activation" && a.status !== "killed")
          : undefined);
      if (byQr) return byQr;
    }
  }
  if (hint.channel) {
    const track = inferTrackFromChannel(hint.channel);
    if (track) {
      const byChannel =
        storedArms.find((a) => a.track === track && a.status !== "killed") ??
        (track === "cold_email"
          ? storedArms.find((a) => (a.track === "vip_salon" || a.track === "bd_venue") && a.status !== "killed")
          : track === "social_organic"
            ? storedArms.find((a) => (a.track === "organic_play" || a.track === "creator_video") && a.status !== "killed")
            : undefined);
      if (byChannel) return byChannel;
    }
  }
  if (hint.desireLane) {
    const byLane = storedArms.find(
      (a) => a.desireLane === hint.desireLane && a.status !== "killed" && a.track !== "agency_reserve",
    );
    if (byLane) return byLane;
  }
  return (
    storedArms.find((a) => a.status === "active" && a.track !== "agency_reserve") ??
    storedArms[0] ??
    null
  );
}

export async function applyAttributionToBandit(
  store: BanditAttributionStore,
  event: AttributionEvent & { readonly replayed?: boolean; readonly banditApplied?: boolean },
  clock: Clock = new RealClock(),
): Promise<StoredBanditArm | null> {
  if (event.replayed === true) {
    const existingArms = await store.listBanditArms({ campaignId: event.campaignId, limit: 200 });
    return event.armId
      ? (existingArms.find((a) => a.id === event.armId || a.armKey === event.armId) ?? null)
      : null;
  }
  const campaign = await store.getCampaign(event.campaignId);
  if (!campaign) return null;

  const task =
    !event.armId && event.taskId && typeof store.getTask === "function"
      ? await store.getTask(event.taskId)
      : null;

  const count = Math.max(1, Math.floor(event.count || 1));
  const meta = event.metadata ?? {};
  const metaSpend =
    typeof meta.spendCents === "number" && Number.isFinite(meta.spendCents) && meta.spendCents > 0
      ? Math.floor(meta.spendCents)
      : 0;
  const metaStops =
    meta.stopped === true
      ? count
      : typeof meta.stopCount === "number" && Number.isFinite(meta.stopCount) && meta.stopCount > 0
        ? Math.floor(meta.stopCount)
        : 0;
  const metaFtcFails =
    meta.ftcFailed === true
      ? count
      : typeof meta.ftcFailCount === "number" && Number.isFinite(meta.ftcFailCount) && meta.ftcFailCount > 0
        ? Math.floor(meta.ftcFailCount)
        : 0;

  const isExposureEvent = EXPOSURE_EVENT_KINDS.has(event.eventKind);
  const isT2JoinEvent = T2_JOIN_EVENT_KINDS.has(event.eventKind);
  const isT3MatchEvent = T3_MATCH_EVENT_KINDS.has(event.eventKind);

  const selectTarget = (storedArms: StoredBanditArm[]): StoredBanditArm | undefined =>
    resolveBanditArmForChannel(storedArms, {
      armId: event.armId,
      channel: typeof meta.channel === "string" ? meta.channel : null,
      taskKind: task?.taskKind ?? null,
      qrBatchCode: event.qrBatchCode,
      desireLane: event.desireLane,
    }) ?? undefined;

  const computeNext = (
    storedArms: StoredBanditArm[],
  ): {
    target: StoredBanditArm;
    upsertInput: (Omit<StoredBanditArm, "id" | "updatedAt"> & { id?: string }) | null;
  } | null => {
    if (storedArms.length === 0) return null;
    const target = selectTarget(storedArms);
    if (!target) return null;
    const exposureIncrement = isExposureEvent
      ? count
      : isT2JoinEvent
        ? Math.max(0, target.signups + count - target.totalContacts)
        : 0;
    const obs: BanditObservation = {
      exposures: exposureIncrement,
      verifiedT2Joins: isT2JoinEvent ? count : 0,
      verifiedT3Matches: isT3MatchEvent ? count : 0,
      stopCount: metaStops,
      ftcFailCount: metaFtcFails,
      spentCents: metaSpend,
    };
    if (
      !obs.exposures &&
      !obs.verifiedT2Joins &&
      !obs.verifiedT3Matches &&
      !obs.stopCount &&
      !obs.ftcFailCount &&
      !obs.spentCents
    ) {
      return { target, upsertInput: null };
    }
    const activeHealthyCount = storedArms.filter((a) => a.status !== "killed").length;
    const allocatorArm = toAllocatorBanditArm(target, campaign);
    const nowIso = new Date(clock.now()).toISOString();
    const updated = recordBanditObservation(
      allocatorArm,
      obs,
      nowIso,
      DEFAULT_BANDIT_POLICY,
      Math.max(1, activeHealthyCount),
    );
    const mappedStatus: StoredBanditArm["status"] =
      updated.state === "halted_safety" || updated.state === "auto_killed"
        ? "killed"
        : updated.state === "paused_low_roi"
          ? "paused"
          : "active";
    const alreadyCountedByStore =
      event.banditApplied === true && Boolean(event.armId && target.id === event.armId);
    return {
      target,
      upsertInput: {
        id: target.id,
        campaignId: target.campaignId,
        armKey: target.armKey,
        label: target.label,
        track: target.track,
        desireLane: target.desireLane ?? null,
        alpha: updated.alpha,
        beta: updated.beta,
        weight: mappedStatus === "killed" ? 0 : target.weight,
        spendCents: updated.spentCents,
        signups: alreadyCountedByStore ? target.signups : updated.verifiedT2Joins,
        verifiedOutcomes: alreadyCountedByStore ? target.verifiedOutcomes : updated.verifiedT3Matches,
        stopEvents: updated.stopCount,
        totalContacts: updated.exposures,
        status: mappedStatus,
      },
    };
  };

  if (typeof store.applyBanditObservationAtomic === "function") {
    let unchangedTarget: StoredBanditArm | null = null;
    const updated = await store.applyBanditObservationAtomic(event.campaignId, (arms) => {
      const next = computeNext(arms);
      if (!next) return null;
      if (!next.upsertInput) {
        unchangedTarget = next.target;
        return null;
      }
      return next.upsertInput;
    });
    return updated ?? unchangedTarget;
  }

  const storedArms = await store.listBanditArms({ campaignId: event.campaignId, limit: 200 });
  const next = computeNext(storedArms);
  if (!next) return null;
  if (!next.upsertInput) return next.target;
  return store.upsertBanditArm(next.upsertInput);
}
