import { describe, expect, test } from "vitest";
import { summarizeRun } from "../service/run-summary.ts";

const log = {
  runId: "run-1",
  engineVersion: "test",
  scored: [],
  funnel: {
    generated: 0, passedHardFilters: 0, deduped: 0, eligible: 0, belowThreshold: 0,
    budgetSkips: 0, selected: 0, exploration: 0, dealbreakers: 0,
    byGenerator: {}, rejectedBy: {}, memberFunnel: {},
  },
  proposalsByGenerator: {},
  judgeModel: undefined,
  judge: { calls: 0, failures: 0, verdicts: [] },
  fairness: {
    gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0,
    viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0,
  },
  emptyStates: [{ reason: "__proto__" }, { reason: "__proto__" }, { reason: "no-candidates" }],
  timingsMs: {},
};

describe("summarizeRun empty-state reasons", () => {
  test("a reason named __proto__ is counted like any other reason", () => {
    const summary = summarizeRun(log as never, [], { at: 0, wallMs: 0 });
    expect(summary.emptyStates).toBe(3);
    expect(Object.hasOwn(summary.emptyStatesByReason, "__proto__")).toBe(true);
    expect(summary.emptyStatesByReason["__proto__"]).toBe(2);
    expect(summary.emptyStatesByReason["no-candidates"]).toBe(1);
    expect(JSON.parse(JSON.stringify(summary.emptyStatesByReason))).toEqual({ ["__proto__"]: 2, "no-candidates": 1 });
  });
});
