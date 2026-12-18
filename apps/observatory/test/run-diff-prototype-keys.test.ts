import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (byGenerator: Record<string, number>): EngineRunSummary => ({
  id: "run", at: 0, engineVersion: "engine-v1", proposals: 0,
  funnel: {}, byGenerator, proposalsByGenerator: {}, rejectedBy: {},
  fairness: { gini: 0, top10Share: 0, zeroExposureShare: 0, newcomerCoverage: 0, viableCoverage: 0, lorenz: [], membersWithProposal: 0, eligibleMembers: 0 },
  top: [],
} as unknown as EngineRunSummary);

describe("runDiff record keys", () => {
  test("a generator named like an Object member diffs against zero, not the inherited member", () => {
    const d = runDiff(summary({}), summary({ constructor: 5, toString: 3 }));
    expect(d.byGenerator.constructor).toEqual({ a: 0, b: 5, delta: 5 });
    expect(d.byGenerator.toString).toEqual({ a: 0, b: 3, delta: 3 });
  });

  test("a __proto__ key stays a data key in the diff", () => {
    const d = runDiff(summary(JSON.parse('{"__proto__":7}')), summary({}));
    expect(Object.hasOwn(d.byGenerator, "__proto__")).toBe(true);
    expect(d.byGenerator["__proto__"]).toEqual({ a: 7, b: 0, delta: -7 });
  });
});
