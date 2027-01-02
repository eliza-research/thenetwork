import {
  effectiveReliabilityStrikes,
  effectiveReliabilityTier,
  RELIABILITY_TIME_DECAY_DAYS,
  RELIABILITY_TIME_DECAY_MS,
  reliabilityNoticeMessage,
  reliabilityRawStrikes,
  reliabilityRecoveryInfo,
  reliabilityTimeDecay,
  type MemberId,
  type ReliabilityEvidence,
  type ReliabilityRecoveryInfo,
} from "@thenetwork/core";
import {
  firstNoShowStrikes, lateCancel4hStrikes, lateCancel24hStrikes,
  repeatNoShowStrikes, rescheduleChurnStrikes,
} from "@thenetwork/core/rules/qualityAndLeague";

export {
  effectiveReliabilityStrikes,
  effectiveReliabilityTier,
  RELIABILITY_TIME_DECAY_DAYS,
  RELIABILITY_TIME_DECAY_MS,
  reliabilityNoticeMessage,
  reliabilityRawStrikes,
  reliabilityRecoveryInfo,
  reliabilityTimeDecay,
  type ReliabilityRecoveryInfo,
};

export type ReliabilityChangeKind =
  | "provisional_no_show"
  | "reverse_provisional_no_show"
  | "reverse_confirmed_no_show"
  | "staff_clear"
  | "confirmed_no_show"
  | "clean_attendance"
  | "late_cancel_4h"
  | "late_cancel_24h"
  | "late_arrival"
  | "ghost_after_yes";

export type MemberReliabilityChange = {
  memberId: MemberId;
  kind: ReliabilityChangeKind;
  legacy?: ReliabilityEvidence;
};

const count = (v: number | undefined): number => (Number.isFinite(v) ? Math.max(0, v!) : 0);
const roundedCount = (v: number | undefined): number => Math.round(count(v));
const provisionalCount = (evidence: ReliabilityEvidence): number =>
  evidence.provisionalNoShow === true ? Math.max(1, roundedCount(evidence.provisionalNoShows)) : 0;

function rawStrikes(evidence: ReliabilityEvidence) {
  return reliabilityRawStrikes(evidence);
}

export function reliabilityTierOf(evidence: ReliabilityEvidence, now?: number) {
  return effectiveReliabilityTier(evidence, now);
}

/**
 * Continuous newcomer-safe Bayesian reliability multiplier in [0.50, 1.00].
 * Returns exact 1.00 when a member has zero adverse reliability events (respecting newcomer grace)
 * or when all strikes have expired via 30-day rolling time decay.
 */
export function memberReliabilityMultiplier(evidence: ReliabilityEvidence | undefined, now?: number): number {
  if (!evidence) return 1;
  const noShows = count(evidence.noShows);
  const ghostAfterYes = count(evidence.ghostAfterYes);
  const lateCancels4h = count(evidence.lateCancels4h);
  const lateCancels24h = count(evidence.lateCancels24h);
  const lateArrivals = count(evidence.lateArrivals);
  const rescheduleChurn = count(evidence.rescheduleChurn);
  const timeDecay = reliabilityTimeDecay(evidence, now);
  const provisional = timeDecay === 0 ? provisionalCount(evidence) : 0;
  const hasExplicitStrikes = count(evidence.strikes) > 0;
  if (
    noShows === 0 && ghostAfterYes === 0 && lateCancels4h === 0 && lateCancels24h === 0
    && lateArrivals === 0 && rescheduleChurn === 0 && provisional === 0 && !hasExplicitStrikes
  ) {
    return 1;
  }
  const raw = rawStrikes(evidence);
  const effective = effectiveReliabilityStrikes(evidence, now);
  if (timeDecay > 0 && effective <= 0) {
    return 1;
  }
  const completed = Math.max(count(evidence.completed90d), count(evidence.completedSinceLastNoShow));
  const weightedAdverse =
    1.5 * (noShows + provisional)
    + 0.6 * (ghostAfterYes + lateCancels4h)
    + 0.35 * (lateArrivals + lateCancels24h + rescheduleChurn);
  const countedBase = (noShows > 0 ? firstNoShowStrikes + (noShows - 1) * repeatNoShowStrikes : 0)
    + lateCancels4h * lateCancel4hStrikes + lateCancels24h * lateCancel24hStrikes
    + (rescheduleChurn + lateArrivals) * rescheduleChurnStrikes + ghostAfterYes * lateCancel4hStrikes;
  const countedStrikes = countedBase
    + (provisional === 0 ? 0
      : noShows > 0 ? provisional * repeatNoShowStrikes
      : firstNoShowStrikes + (provisional - 1) * repeatNoShowStrikes);
  const excessStrikes = Math.max(0, count(evidence.strikes) - countedStrikes);
  const impliedNoShows = excessStrikes <= firstNoShowStrikes
    ? excessStrikes / firstNoShowStrikes
    : 1 + (excessStrikes - firstNoShowStrikes) / repeatNoShowStrikes;
  const decayFactor = timeDecay > 0 && raw > 0 ? Math.min(1, effective / raw) : 1;
  const effectiveAdverse = (weightedAdverse + 1.5 * impliedNoShows) * decayFactor;
  const score = (completed + 5) / (completed + effectiveAdverse + 5);
  return Math.max(0.5, Math.min(1, score));
}

function priorNoShowStrikes(evidence: ReliabilityEvidence): number {
  const other = roundedCount(evidence.lateCancels4h) * lateCancel4hStrikes
    + roundedCount(evidence.lateCancels24h) * lateCancel24hStrikes
    + roundedCount(evidence.rescheduleChurn) * rescheduleChurnStrikes
    + roundedCount(evidence.lateArrivals) * rescheduleChurnStrikes
    + roundedCount(evidence.ghostAfterYes) * lateCancel4hStrikes;
  return rawStrikes(evidence) - other;
}

export function reliabilityEvidenceMoreRestrictive(a: ReliabilityEvidence, b: ReliabilityEvidence, now?: number): boolean {
  const aEffective = effectiveReliabilityStrikes(a, now);
  const bEffective = effectiveReliabilityStrikes(b, now);
  return aEffective > bEffective || (aEffective === bEffective && !!a.provisionalNoShow && !b.provisionalNoShow);
}

/** Materialize any elapsed 30-day rolling time decay before recording a fresh adverse event. */
function decayedBaselineStrikes(before: ReliabilityEvidence, now?: number): number {
  const raw = rawStrikes(before);
  const timeDecay = reliabilityTimeDecay(before, now);
  return Math.max(0, raw - timeDecay);
}

export function recordReliabilityChange(
  before: ReliabilityEvidence,
  kind: ReliabilityChangeKind,
  now?: number,
): ReliabilityEvidence {
  const strikes = rawStrikes(before);
  const stamp = now !== undefined && Number.isFinite(now) ? { lastStrikeAt: now, updatedAt: now } : {};
  const adverseBase = now !== undefined ? decayedBaselineStrikes(before, now) : strikes;
  const hadPriorNoShow = now !== undefined
    ? (adverseBase > 0 && priorNoShowStrikes(before) >= firstNoShowStrikes)
    : priorNoShowStrikes(before) >= firstNoShowStrikes;
  switch (kind) {
    case "provisional_no_show":
      return {
        ...before,
        strikes: adverseBase + (hadPriorNoShow ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0,
        provisionalNoShow: true,
        provisionalNoShows: provisionalCount(before) + 1,
        ...stamp,
      };
    case "confirmed_no_show": {
      const remaining = Math.max(0, provisionalCount(before) - 1);
      return {
        ...before,
        noShows: (before.noShows ?? 0) + 1,
        strikes: before.provisionalNoShow
          ? adverseBase
          : adverseBase + (hadPriorNoShow ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0,
        provisionalNoShow: remaining > 0,
        provisionalNoShows: remaining,
        ...stamp,
      };
    }
    case "reverse_provisional_no_show": {
      if (!before.provisionalNoShow) return before;
      const charged = priorNoShowStrikes(before) >= firstNoShowStrikes + repeatNoShowStrikes
        ? repeatNoShowStrikes
        : firstNoShowStrikes;
        const reduced = Math.max(0, strikes - charged);
      const remaining = Math.max(0, provisionalCount(before) - 1);
      return { ...before, strikes: reduced, provisionalNoShow: remaining > 0, provisionalNoShows: remaining };
    }
    case "reverse_confirmed_no_show": {
      const charged = priorNoShowStrikes(before) >= firstNoShowStrikes + repeatNoShowStrikes
        ? repeatNoShowStrikes
        : firstNoShowStrikes;
      const reduced = Math.max(0, strikes - charged);
      return {
        ...before,
        noShows: Math.max(0, (before.noShows ?? 0) - 1),
        strikes: reduced,
        provisionalNoShow: false,
        ...(now !== undefined && Number.isFinite(now) ? { updatedAt: now } : {}),
      };
    }
    case "staff_clear":
      return {
        ...before,
        noShows: 0,
        strikes: 0,
        lateCancels4h: 0,
        lateCancels24h: 0,
        rescheduleChurn: 0,
        lateArrivals: 0,
        ghostAfterYes: 0,
        provisionalNoShow: false,
        ...(now !== undefined && Number.isFinite(now) ? { updatedAt: now, lastStrikeAt: undefined } : {}),
      };
    case "clean_attendance": {
      const clean = before.completedSinceLastNoShow + 1;
      return { ...before, strikes, completedSinceLastNoShow: clean };
    }
    case "late_cancel_4h":
      return {
        ...before,
        strikes: adverseBase + lateCancel4hStrikes,
        completedSinceLastNoShow: 0,
        lateCancels4h: (before.lateCancels4h ?? 0) + 1,
        ...stamp,
      };
    case "late_cancel_24h":
      return {
        ...before,
        strikes: adverseBase + lateCancel24hStrikes,
        completedSinceLastNoShow: 0,
        lateCancels24h: (before.lateCancels24h ?? 0) + 1,
        ...stamp,
      };
    case "late_arrival":
      return {
        ...before,
        strikes: adverseBase + rescheduleChurnStrikes,
        completedSinceLastNoShow: 0,
        lateArrivals: (before.lateArrivals ?? 0) + 1,
        ...stamp,
      };
    case "ghost_after_yes":
      return {
        ...before,
        strikes: adverseBase + lateCancel4hStrikes,
        completedSinceLastNoShow: 0,
        ghostAfterYes: (before.ghostAfterYes ?? 0) + 1,
        ...stamp,
      };
  }
}
