import { describe, expect, test } from "vitest";
import { summarizeRun } from "../src/engineCapture.ts";

const log = {
  runId: "run-1", engineVersion: "engine-v1", judgeModel: "stand-in",
  funnel: { generated: 2, passedHardFilters: 2, deduped: 0, eligible: 2, belowThreshold: 0, budgetSkips: 0, selected: 1, exploration: 0, dealbreakers: 0, byGenerator: {}, rejectedBy: {}, memberFunnel: {} },
  scored: [
    { key: "a", generator: "g", participants: ["a,b", "c"], score: 2, eligible: true, reason: undefined, components: {} },
    { key: "b", generator: "g", participants: ["b,c", "a"], score: 1, eligible: true, reason: undefined, components: {} },
  ],
  emptyStates: [],
  fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0, viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0 },
  judge: { calls: 0, failures: 0, verdicts: [] },
  proposalsByGenerator: {}, searchOutcomes: [], timingsMs: {},
};

describe("summarizeRun selected marking", () => {
  test("participant ids containing commas do not collide with a different participant set", () => {
    const summary = summarizeRun(log as never, [{ id: "p1", participants: ["a", "b,c"], judged: false }] as never, { at: 0, wallMs: 0 });
    expect(summary.top.map(t => [t.key, t.selected])).toEqual([["a", false], ["b", true]]);
  });
});
