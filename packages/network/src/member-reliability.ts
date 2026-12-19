import type { MemberId, ReliabilityEvidence } from "@thenetwork/core";
import {
  firstNoShowStrikes, lateCancel4hStrikes, lateCancel24hStrikes,
  reliabilityEffectiveStrikes, reliabilityTier, repeatNoShowStrikes, rescheduleChurnStrikes,
} from "@thenetwork/core/rules/qualityAndLeague";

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
  /** For confirmed_no_show: true when this confirmation settles an outstanding provisional. */
  provisional?: boolean;
};

const count = (v: number | undefined): number => (Number.isFinite(v) ? Math.max(0, v!) : 0);
const roundedCount = (v: number | undefined): number => Math.round(count(v));

function rawStrikes(evidence: ReliabilityEvidence) {
  const noShows = count(evidence.noShows);
  const absent = noShows <= 0 ? 0
    : firstNoShowStrikes + Math.max(0, noShows - 1) * repeatNoShowStrikes;
  const counted = absent + roundedCount(evidence.lateCancels4h) * lateCancel4hStrikes
    + roundedCount(evidence.lateCancels24h) * lateCancel24hStrikes
    + roundedCount(evidence.rescheduleChurn) * rescheduleChurnStrikes
    + roundedCount(evidence.lateArrivals) * rescheduleChurnStrikes
    + roundedCount(evidence.ghostAfterYes) * lateCancel4hStrikes;
  return Math.max(roundedCount(evidence.strikes), counted);
}

export function reliabilityTierOf(evidence: ReliabilityEvidence) {
  return reliabilityTier(
    reliabilityEffectiveStrikes(rawStrikes(evidence), Math.round(count(evidence.completedSinceLastNoShow))),
    evidence.provisionalNoShow === true,
  );
}

/**
 * Continuous newcomer-safe Bayesian reliability multiplier in [0.50, 1.00].
 * Returns exact 1.00 when a member has zero adverse reliability events (respecting newcomer grace).
 */
export function memberReliabilityMultiplier(evidence: ReliabilityEvidence | undefined): number {
  if (!evidence) return 1;
  const noShows = count(evidence.noShows);
  const ghostAfterYes = count(evidence.ghostAfterYes);
  const lateCancels4h = count(evidence.lateCancels4h);
  const lateCancels24h = count(evidence.lateCancels24h);
  const lateArrivals = count(evidence.lateArrivals);
  const rescheduleChurn = count(evidence.rescheduleChurn);
  const provisional = evidence.provisionalNoShow === true ? 1 : 0;
  const hasExplicitStrikes = count(evidence.strikes) > 0;
  if (
    noShows === 0 && ghostAfterYes === 0 && lateCancels4h === 0 && lateCancels24h === 0
    && lateArrivals === 0 && rescheduleChurn === 0 && provisional === 0 && !hasExplicitStrikes
  ) {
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
    + (provisional ? (countedBase > 0 ? repeatNoShowStrikes : firstNoShowStrikes) : 0);
  const excessStrikes = Math.max(0, count(evidence.strikes) - countedStrikes);
  const impliedNoShows = excessStrikes <= firstNoShowStrikes
    ? excessStrikes / firstNoShowStrikes
    : 1 + (excessStrikes - firstNoShowStrikes) / repeatNoShowStrikes;
  const effectiveAdverse = weightedAdverse + 1.5 * impliedNoShows;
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

export function reliabilityEvidenceMoreRestrictive(a: ReliabilityEvidence, b: ReliabilityEvidence): boolean {
  const aEffective = reliabilityEffectiveStrikes(rawStrikes(a), a.completedSinceLastNoShow);
  const bEffective = reliabilityEffectiveStrikes(rawStrikes(b), b.completedSinceLastNoShow);
  return aEffective > bEffective || (aEffective === bEffective && !!a.provisionalNoShow && !b.provisionalNoShow);
}

export function recordReliabilityChange(
  before: ReliabilityEvidence,
  kind: ReliabilityChangeKind,
  opts: { provisional?: boolean } = {},
): ReliabilityEvidence {
  const strikes = rawStrikes(before);
  // A member can hold provisionals from several meetups at once; the boolean alone
  // cannot say how many are outstanding, so each confirm/reverse consumes one.
  const outstanding = roundedCount(before.provisionalNoShowCount ?? (before.provisionalNoShow ? 1 : 0));
  switch (kind) {
    case "provisional_no_show":
      return {
        ...before,
        strikes: strikes + (priorNoShowStrikes(before) >= firstNoShowStrikes ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0,
        provisionalNoShow: true,
        provisionalNoShowCount: outstanding + 1,
      };
    case "confirmed_no_show": {
      const consumes = opts.provisional ?? outstanding > 0;
      const nextCount = consumes ? Math.max(0, outstanding - 1) : outstanding;
      return {
        ...before,
        noShows: (before.noShows ?? 0) + 1,
        strikes: consumes && outstanding > 0
          ? strikes
          : strikes + (priorNoShowStrikes(before) >= firstNoShowStrikes ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0,
        provisionalNoShow: nextCount > 0,
        provisionalNoShowCount: nextCount,
      };
    }
    case "reverse_provisional_no_show": {
      if (outstanding <= 0) return before;
      const charged = outstanding >= 2 || priorNoShowStrikes(before) >= firstNoShowStrikes + repeatNoShowStrikes
          ? repeatNoShowStrikes
        : firstNoShowStrikes;
        const reduced = Math.max(0, strikes - charged);
      const nextCount = outstanding - 1;
      return { ...before, strikes: reduced, provisionalNoShow: nextCount > 0, provisionalNoShowCount: nextCount };
    }
    case "clean_attendance": {
      const clean = before.completedSinceLastNoShow + 1;
      return { ...before, strikes, completedSinceLastNoShow: clean };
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
