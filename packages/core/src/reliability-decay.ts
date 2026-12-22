import { DAY } from "./clock.ts";
import {
  firstNoShowStrikes,
  lateCancel24hStrikes,
  lateCancel4hStrikes,
  relCleanAttendancesPerDecay,
  relCoolOffThreshold,
  reliabilityEffectiveStrikes,
  reliabilityStrikeDecay,
  reliabilityTier,
  repeatNoShowStrikes,
  rescheduleChurnStrikes,
  type ReliabilityTier,
} from "./generated/qualityAndLeague.ts";
import type { ReliabilityEvidence } from "./types.ts";

/** Every 30 clean elapsed days since the last adverse strike steps down 1 strike so no member is permanently bricked. */
export const RELIABILITY_TIME_DECAY_DAYS = 30;
export const RELIABILITY_TIME_DECAY_MS = RELIABILITY_TIME_DECAY_DAYS * DAY;

const nonNeg = (v: number | undefined): number => (Number.isFinite(v) ? Math.max(0, v!) : 0);
const roundedNonNeg = (v: number | undefined): number => Math.round(nonNeg(v));

export function reliabilityRawStrikes(evidence: ReliabilityEvidence): number {
  const noShows = roundedNonNeg(evidence.noShows);
  const absent = noShows <= 0 ? 0 : firstNoShowStrikes + Math.max(0, noShows - 1) * repeatNoShowStrikes;
  const counted = absent
    + roundedNonNeg(evidence.lateCancels4h) * lateCancel4hStrikes
    + roundedNonNeg(evidence.lateCancels24h) * lateCancel24hStrikes
    + roundedNonNeg(evidence.rescheduleChurn) * rescheduleChurnStrikes
    + roundedNonNeg(evidence.lateArrivals) * rescheduleChurnStrikes
    + roundedNonNeg(evidence.ghostAfterYes) * lateCancel4hStrikes;
  return Math.max(roundedNonNeg(evidence.strikes), counted);
}

const validPositiveTs = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

export function reliabilityAnchorMs(evidence: ReliabilityEvidence): number | undefined {
  return validPositiveTs(evidence.lastStrikeAt) ?? validPositiveTs(evidence.updatedAt);
}

/**
 * Rolling 30-day time-based strike decay: 1 strike drops off for every full 30 clean days elapsed
 * since the last adverse reliability event (`lastStrikeAt` / `updatedAt`).
 */
export function reliabilityTimeDecay(evidence: ReliabilityEvidence, now?: number): number {
  const anchor = reliabilityAnchorMs(evidence);
  if (now === undefined || anchor === undefined || !Number.isFinite(now) || now <= anchor) return 0;
  return Math.floor((now - anchor) / RELIABILITY_TIME_DECAY_MS);
}

export function effectiveReliabilityStrikes(evidence: ReliabilityEvidence, now?: number): number {
  const raw = reliabilityRawStrikes(evidence);
  const clean = roundedNonNeg(evidence.completedSinceLastNoShow);
  const afterClean = reliabilityEffectiveStrikes(raw, clean);
  const timeDecay = reliabilityTimeDecay(evidence, now);
  return Math.max(0, afterClean - timeDecay);
}

export function effectiveReliabilityTier(evidence: ReliabilityEvidence, now?: number): ReliabilityTier {
  const effective = effectiveReliabilityStrikes(evidence, now);
  const timeDecay = reliabilityTimeDecay(evidence, now);
  // A provisional no-show cannot keep a member stuck once a clean 30-day decay window has elapsed.
  const provisionalActive = evidence.provisionalNoShow === true && timeDecay === 0;
  return reliabilityTier(effective, provisionalActive);
}

export interface ReliabilityRecoveryInfo {
  readonly rawStrikes: number;
  readonly cleanDecay: number;
  readonly timeDecay: number;
  readonly effectiveStrikes: number;
  readonly tier: ReliabilityTier;
  readonly inCoolOff: boolean;
  readonly lastStrikeAt: number | null;
  readonly nextDecayAt: number | null;
  readonly coolOffEndsAt: number | null;
  readonly fullClearAt: number | null;
  readonly daysUntilNextDecay: number | null;
  readonly daysUntilCoolOffLifts: number | null;
}

export function reliabilityRecoveryInfo(evidence: ReliabilityEvidence, now?: number): ReliabilityRecoveryInfo {
  const rawStrikes = reliabilityRawStrikes(evidence);
  const cleanDecay = reliabilityStrikeDecay(roundedNonNeg(evidence.completedSinceLastNoShow));
  const timeDecay = reliabilityTimeDecay(evidence, now);
  const effectiveStrikes = effectiveReliabilityStrikes(evidence, now);
  const tier = effectiveReliabilityTier(evidence, now);
  const inCoolOff = tier === "RelCoolOff" || tier === "RelSuspended";
  const anchor = reliabilityAnchorMs(evidence) ?? null;
  const clockNow = now !== undefined && Number.isFinite(now)
    ? (anchor !== null ? Math.max(anchor, now) : now)
    : anchor;

  let nextDecayAt: number | null = null;
  let coolOffEndsAt: number | null = null;
  let fullClearAt: number | null = null;
  let daysUntilNextDecay: number | null = null;
  let daysUntilCoolOffLifts: number | null = null;

  if (effectiveStrikes > 0 && anchor !== null && clockNow !== null) {
    nextDecayAt = anchor + (timeDecay + 1) * RELIABILITY_TIME_DECAY_MS;
    daysUntilNextDecay = Math.max(1, Math.ceil((nextDecayAt - clockNow) / DAY));
    fullClearAt = anchor + (timeDecay + effectiveStrikes) * RELIABILITY_TIME_DECAY_MS;
    if (effectiveStrikes >= relCoolOffThreshold) {
      const stepsToExitCoolOff = effectiveStrikes - (relCoolOffThreshold - 1);
      coolOffEndsAt = anchor + (timeDecay + stepsToExitCoolOff) * RELIABILITY_TIME_DECAY_MS;
      daysUntilCoolOffLifts = Math.max(1, Math.ceil((coolOffEndsAt - clockNow) / DAY));
    }
  }

  return {
    rawStrikes,
    cleanDecay,
    timeDecay,
    effectiveStrikes,
    tier,
    inCoolOff,
    lastStrikeAt: anchor,
    nextDecayAt,
    coolOffEndsAt,
    fullClearAt,
    daysUntilNextDecay,
    daysUntilCoolOffLifts,
  };
}

/**
 * Member-facing explanation of active reliability strikes, automatic 30-day decay,
 * clean-attendance recovery, and mistaken-no-show dispute options.
 */
export function reliabilityNoticeMessage(info: ReliabilityRecoveryInfo): string | null {
  if (info.effectiveStrikes <= 0 && info.tier === "RelOk") return null;
  const strikeWord = info.effectiveStrikes === 1 ? "strike" : "strikes";
  const nextDecayPart = info.daysUntilNextDecay !== null
    ? `1 strike expires automatically every ${RELIABILITY_TIME_DECAY_DAYS} clean days (next drop in ${info.daysUntilNextDecay} ${info.daysUntilNextDecay === 1 ? "day" : "days"}).`
    : `1 strike expires automatically every ${RELIABILITY_TIME_DECAY_DAYS} clean days.`;
  const disputePart = `If a no-show was recorded by mistake, reply DISPUTE NO-SHOW or text HELP for support review.`;

  if (info.inCoolOff) {
    const reopenPart = info.daysUntilCoolOffLifts !== null
      ? `New introductions reopen automatically in ${info.daysUntilCoolOffLifts} ${info.daysUntilCoolOffLifts === 1 ? "day" : "days"} (with quick confirmation before meetups).`
      : `New introductions reopen automatically after ${RELIABILITY_TIME_DECAY_DAYS} clean days (with quick confirmation before meetups).`;
    return `Heads up: your account is in a temporary reliability cool-off (${info.effectiveStrikes} active ${strikeWord}) after recent missed plans or late cancellations. ${reopenPart} ${nextDecayPart} Once back, every ${relCleanAttendancesPerDecay} clean attendances also clears a strike. ${disputePart}`;
  }
  if (info.tier === "RelConfirmRequired") {
    return `Heads up: you have ${info.effectiveStrikes} active reliability ${strikeWord}, so we'll ask for a quick confirmation before upcoming meetups. ${nextDecayPart} Every ${relCleanAttendancesPerDecay} clean attendances also clears a strike. ${disputePart}`;
  }
  return null;
}
