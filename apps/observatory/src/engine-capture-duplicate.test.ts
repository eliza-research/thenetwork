import { describe, expect, it } from "vitest";
import { summarizeRun } from "./engineCapture.ts";

describe("summarizeRun", () => {
  it("the same proposal handed in twice is counted once", () => {
    const log = {
      runId: "r1", engineVersion: "v1", judgeModel: "m", scored: [], emptyStates: [],
      funnel: { generated: 0, passedHardFilters: 0, deduped: 0, eligible: 0, belowThreshold: 0, budgetSkips: 0, selected: 0, exploration: 0, dealbreakers: 0, byGenerator: {}, rejectedBy: {}, memberFunnel: {} },
      judge: { calls: 0, failures: 0, verdicts: [] }, proposalsByGenerator: {},
      fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0, viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0 },
      timingsMs: {},
    };
    const p = { id: "p1", participants: ["a", "b"], judged: true };
    const s = summarizeRun(log as never, [p, p] as never, { at: 1, wallMs: 1 });
    expect(s.proposals).toBe(1);
    expect(s.proposalIds).toEqual(["p1"]);
  });
});
