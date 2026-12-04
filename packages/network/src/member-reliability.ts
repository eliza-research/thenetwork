import type { MemberId, ReliabilityEvidence } from "@thenetwork/core";
import {
  firstNoShowStrikes, lateCancel4hStrikes, lateCancel24hStrikes, relCleanAttendancesPerDecay,
  reliabilityEffectiveStrikes, repeatNoShowStrikes, rescheduleChurnStrikes,
} from "../../core/src/generated/qualityAndLeague.ts";

export type ReliabilityChangeKind = "provisional_no_show" | "confirmed_no_show" | "clean_attendance" | "late_cancel_4h" | "late_cancel_24h";

export type MemberReliabilityChange = {
  memberId: MemberId;
  kind: ReliabilityChangeKind;
  legacy?: ReliabilityEvidence;
};

function rawStrikes(evidence: ReliabilityEvidence) {
  const absent = evidence.noShows > 0 ? firstNoShowStrikes + (evidence.noShows - 1) * repeatNoShowStrikes : 0;
  return evidence.strikes ?? absent + (evidence.lateCancels4h ?? 0) * lateCancel4hStrikes
    + (evidence.lateCancels24h ?? 0) * lateCancel24hStrikes + (evidence.rescheduleChurn ?? 0) * rescheduleChurnStrikes;
}

function priorNoShowStrikes(evidence: ReliabilityEvidence): number {
  const other = (evidence.lateCancels4h ?? 0) * lateCancel4hStrikes
    + (evidence.lateCancels24h ?? 0) * lateCancel24hStrikes
    + (evidence.rescheduleChurn ?? 0) * rescheduleChurnStrikes;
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
    case "confirmed_no_show":
      return { ...before, strikes: strikes + (priorNoShowStrikes(before) >= firstNoShowStrikes ? repeatNoShowStrikes : firstNoShowStrikes),
        completedSinceLastNoShow: 0, provisionalNoShow: kind === "provisional_no_show" || !!before.provisionalNoShow };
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
  }
}
