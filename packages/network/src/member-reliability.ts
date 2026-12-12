import type { MemberId, ReliabilityEvidence } from "@thenetwork/core";
import {
  firstNoShowStrikes, lateCancel4hStrikes, lateCancel24hStrikes, relCleanAttendancesPerDecay,
  reliabilityEffectiveStrikes, reliabilityTier, repeatNoShowStrikes, rescheduleChurnStrikes,
} from "../../core/src/generated/qualityAndLeague.ts";

export type ReliabilityChangeKind =
  | "provisional_no_show"
  | "reverse_provisional_no_show"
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

function rawStrikes(evidence: ReliabilityEvidence) {
  const absent = evidence.noShows <= 0 ? 0
    : firstNoShowStrikes + Math.max(0, evidence.noShows - 1) * repeatNoShowStrikes;
  const counted = absent + Math.max(0, Math.round(evidence.lateCancels4h ?? 0)) * lateCancel4hStrikes
    + Math.max(0, Math.round(evidence.lateCancels24h ?? 0)) * lateCancel24hStrikes
    + Math.max(0, Math.round(evidence.rescheduleChurn ?? 0)) * rescheduleChurnStrikes
    + Math.max(0, Math.round(evidence.lateArrivals ?? 0)) * rescheduleChurnStrikes
    + Math.max(0, Math.round(evidence.ghostAfterYes ?? 0)) * lateCancel4hStrikes;
  return Math.max(evidence.strikes !== undefined ? Math.max(0, Math.round(evidence.strikes)) : 0, counted);
}

export function reliabilityTierOf(evidence: ReliabilityEvidence) {
  return reliabilityTier(
    reliabilityEffectiveStrikes(rawStrikes(evidence), Math.max(0, Math.round(evidence.completedSinceLastNoShow))),
    evidence.provisionalNoShow === true,
  );
}

/**
 * Continuous newcomer-safe Bayesian reliability multiplier in [0.50, 1.00].
 * Returns exact 1.00 when a member has zero adverse reliability events (respecting newcomer grace).
 */
export function memberReliabilityMultiplier(evidence: ReliabilityEvidence | undefined): number {
  if (!evidence) return 1;
  const noShows = Math.max(0, evidence.noShows ?? 0);
  const ghostAfterYes = Math.max(0, evidence.ghostAfterYes ?? 0);
  const lateCancels4h = Math.max(0, evidence.lateCancels4h ?? 0);
  const lateCancels24h = Math.max(0, evidence.lateCancels24h ?? 0);
  const lateArrivals = Math.max(0, evidence.lateArrivals ?? 0);
  const rescheduleChurn = Math.max(0, evidence.rescheduleChurn ?? 0);
  const provisional = evidence.provisionalNoShow === true ? 1 : 0;
  const hasExplicitStrikes = (evidence.strikes ?? 0) > 0;
  if (
    noShows === 0 && ghostAfterYes === 0 && lateCancels4h === 0 && lateCancels24h === 0
    && lateArrivals === 0 && rescheduleChurn === 0 && provisional === 0 && !hasExplicitStrikes
  ) {
    return 1;
  }
  const completed = Math.max(0, evidence.completed90d ?? 0, evidence.completedSinceLastNoShow ?? 0);
  const weightedAdverse =
    1.5 * (noShows + provisional)
    + 0.6 * (ghostAfterYes + lateCancels4h)
    + 0.35 * (lateArrivals + lateCancels24h + rescheduleChurn);
  const countedBase = (noShows > 0 ? firstNoShowStrikes + (noShows - 1) * repeatNoShowStrikes : 0)
    + lateCancels4h * lateCancel4hStrikes + lateCancels24h * lateCancel24hStrikes
    + (rescheduleChurn + lateArrivals) * rescheduleChurnStrikes + ghostAfterYes * lateCancel4hStrikes;
  const countedStrikes = countedBase
    + (provisional ? (countedBase > 0 ? repeatNoShowStrikes : firstNoShowStrikes) : 0);
  const excessStrikes = Math.max(0, (evidence.strikes ?? 0) - countedStrikes);
  const impliedNoShows = excessStrikes <= firstNoShowStrikes
    ? excessStrikes / firstNoShowStrikes
    : 1 + (excessStrikes - firstNoShowStrikes) / repeatNoShowStrikes;
  const effectiveAdverse = weightedAdverse + 1.5 * impliedNoShows;
  const score = (completed + 5) / (completed + effectiveAdverse + 5);
  return Math.max(0.5, Math.min(1, score));
}

function priorNoShowStrikes(evidence: ReliabilityEvidence): number {
  const other = Math.max(0, Math.round(evidence.lateCancels4h ?? 0)) * lateCancel4hStrikes
    + Math.max(0, Math.round(evidence.lateCancels24h ?? 0)) * lateCancel24hStrikes
    + Math.max(0, Math.round(evidence.rescheduleChurn ?? 0)) * rescheduleChurnStrikes
    + Math.max(0, Math.round(evidence.lateArrivals ?? 0)) * rescheduleChurnStrikes
    + Math.max(0, Math.round(evidence.ghostAfterYes ?? 0)) * lateCancel4hStrikes;
  return rawStrikes(evidence) - other;
}

export function reliabilityEvidenceMoreRestrictive(a: ReliabilityEvidence, b: ReliabilityEvidence): boolean {
  const aEffective = reliabilityEffectiveStrikes(rawStrikes(a), a.completedSinceLastNoShow);
  const bEffective = reliabilityEffectiveStrikes(rawStrikes(b), b.completedSinceLastNoShow);
  return aEffective > bEffective || (aEffective === bEffective && !!a.provisionalNoShow && !b.provisionalNoShow);
}

export function recordReliabilityChange(before: ReliabilityEvidence, kind: ReliabilityChangeKind): ReliabilityEvidence {
  const strikes = rawStrikes(before);
  switch (kind) {
    case "provisional_no_show":
      return {
        ...before,
        strikes: strikes + (priorNoShowStrikes(before) >= firstNoShowStrikes ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0,
        provisionalNoShow: true,
      };
    case "confirmed_no_show":
      return {
        ...before,
        noShows: (before.noShows ?? 0) + 1,
        strikes: before.provisionalNoShow
          ? strikes
          : strikes + (priorNoShowStrikes(before) >= firstNoShowStrikes ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0,
        provisionalNoShow: false,
      };
    case "reverse_provisional_no_show": {
      if (!before.provisionalNoShow) return before;
      const charged = priorNoShowStrikes(before) >= firstNoShowStrikes + repeatNoShowStrikes
          ? repeatNoShowStrikes
        : firstNoShowStrikes;
        const reduced = Math.max(0, strikes - charged);
      return { ...before, strikes: reduced, provisionalNoShow: false };
    }
    case "clean_attendance": {
      const clean = before.completedSinceLastNoShow + 1;
      return { ...before, strikes, completedSinceLastNoShow: clean,
        provisionalNoShow: clean < relCleanAttendancesPerDecay && !!before.provisionalNoShow };
    }
    case "late_cancel_4h":
      return { ...before, strikes: strikes + lateCancel4hStrikes, completedSinceLastNoShow: 0,
        lateCancels4h: (before.lateCancels4h ?? 0) + 1 };
    case "late_cancel_24h":
      return { ...before, strikes: strikes + lateCancel24hStrikes, completedSinceLastNoShow: 0,
        lateCancels24h: (before.lateCancels24h ?? 0) + 1 };
    case "late_arrival":
      return { ...before, strikes: strikes + rescheduleChurnStrikes, completedSinceLastNoShow: 0,
        lateArrivals: (before.lateArrivals ?? 0) + 1 };
    case "ghost_after_yes":
      return { ...before, strikes: strikes + lateCancel4hStrikes, completedSinceLastNoShow: 0,
        ghostAfterYes: (before.ghostAfterYes ?? 0) + 1 };
  }
}
