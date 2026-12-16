import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (byGenerator: Record<string, number>): EngineRunSummary => ({
  id: "run", at: 0, engineVersion: "engine-v1", proposals: 0, wallMs: 0,
  funnel: { generated: 0, passedHardFilters: 0, deduped: 0, eligible: 0, belowThreshold: 0, budgetSkips: 0, selected: 0, exploration: 0, dealbreakers: 0 },
  byGenerator, proposalsByGenerator: {}, rejectedBy: {}, memberFunnel: {},
  fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0, viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0 },
  top: [],
} as unknown as EngineRunSummary);

describe("runDiff", () => {
  test("a generator named __proto__ keeps its row in the diff", () => {
    const a = summary(JSON.parse('{"__proto__":5,"plain":1}'));
    const b = summary(JSON.parse('{"__proto__":7,"plain":2}'));
    const diff = runDiff(a, b);
    expect(Object.hasOwn(diff.byGenerator, "__proto__")).toBe(true);
    expect(diff.byGenerator["__proto__"]).toEqual({ a: 5, b: 7, delta: 2 });
    expect(JSON.parse(JSON.stringify(diff.byGenerator))["__proto__"]).toEqual({ a: 5, b: 7, delta: 2 });
  });
});
