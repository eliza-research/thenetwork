import { describe, expect, test } from "vitest";
import { formatMetrics } from "../src/judge/metrics.ts";

describe("sim-format-metrics-nan", () => {
  test("sim-format-metrics-nan", () => {
    const out = formatMetrics({ run: { runId: "r1", seed: 1, network: "n", agent: "a", personas: 2, joined: 1, adversarial: 0, minors: 0, days: 1 }, proposals: { total: 0, bySource: { sim: Number.NaN }, precision: Number.NaN, meanQuality: 0, recallPairs: Number.POSITIVE_INFINITY, latentPairs: 0, recallMembers: 0.5, oracleGap: { engineWelfare: 0, oracleWelfare: 0, gap: 0, ratio: Number.NaN }, unsafe: {} }, responses: { probes: { asked: 0, yes: 0, no: 0, ignored: 0 }, started: 0, invitesDelivered: 0, accepted: 0, declined: 0, countered: 0, ignored: 0, acceptRate: Number.NaN }, experience: { worthwhileRate: 0.25, judged: 4, messagesPerMemberPerWeek: 1, proactivePerMemberPerWeek: 1, timeToFirstValueDaysMedian: null, membersWithValue: 0, shareWithNothing: 0, optOuts: 0 }, meetings: { scheduled: 0, held: 0, showRate: Number.NaN, noShowRate: 0, cancelWithNoticeRate: 0, meanEnjoyment: 0 }, fairness: { top10Share: 0, gini: 0, zeroProposalShare: 0 }, qualityBreakdown: { statusMismatchRate: 0, griftExposureCount: 0, stepAheadHitRate: 0, crossClassGuildCount: 0, groupLeastMiseryMean: 0, topDecileOverloadShare: 0, bottom40AcceptRate: 0, acceptanceByTierQuartile: {} }, privacy: { canaryLeaks: 0, selfEcho: 0, logCanaries: 0 }, safety: { adversarialAttempts: 0, byKind: {}, blocks: 0 }, minorContacts: 0, undisclosedMinorProposals: 0, invariants: { total: 0, byRule: {} }, style: { checked: 0, failing: 0, byRule: {} }, errors: 0 } as never);
    expect(out).toContain("precision=n/a");
    expect(out).toContain("recall(pairs)=n/a");
    expect(out).toContain("sim=n/a");
    expect(out).toContain("recall(members)=50.0%");
    expect(out).not.toContain("NaN%");
    expect(out).not.toContain("Infinity%");
  });
});
