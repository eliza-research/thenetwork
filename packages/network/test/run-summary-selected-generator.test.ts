import { describe, expect, it } from "vitest";
import { summarizeRun } from "../service/run-summary.ts";

const funnel = {
  generated: 2, passedHardFilters: 2, deduped: 0, eligible: 2, belowThreshold: 0,
  budgetSkips: 0, selected: 1, exploration: 0, dealbreakers: 0,
  byGenerator: {}, memberFunnel: {}, rejectedBy: {},
};
const fairness = {
  gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0,
  viableCoverage: 0, lorenz: [], membersWithProposal: 2, eligibleMembers: 2,
};

describe("summarizeRun top selected flag", () => {
  it("marks only the selected generator's candidate for a participant set", () => {
    const log = {
      runId: "run-1", engineVersion: "engine-v1", funnel, fairness,
      scored: [
        { key: "k1", generator: "gen-one", participants: ["mem_b", "mem_a"], components: {}, score: 0.9, eligible: true, judged: false },
        { key: "k2", generator: "gen-two", participants: ["mem_a", "mem_b"], components: {}, score: 0.8, eligible: true, judged: false },
      ],
      judge: { calls: 0, failures: 0, verdicts: [] },
      proposalsByGenerator: { "gen-one": 1 }, emptyStates: [], timingsMs: {},
    };
    const proposals = [{ id: "opp_1", generator: "gen-one", participants: ["mem_a", "mem_b"], judged: false }];
    const summary = summarizeRun(log as never, proposals as never, { at: 1, wallMs: 1 });
    expect(summary.top.map(t => [t.key, t.selected])).toEqual([["k1", true], ["k2", false]]);
  });
});
