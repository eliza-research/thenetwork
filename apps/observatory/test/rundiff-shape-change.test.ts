import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (funnel: Record<string, unknown>) => ({
  id: "run", at: 0, engineVersion: "v1", proposals: 0,
  funnel, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {},
  fairness: { gini: 0.1, lorenz: [0, 1] }, top: [],
}) as unknown as EngineRunSummary;

describe("runDiff shape-changed metrics", () => {
  test("a metric that is an array on one side and a number on the other is reported", () => {
    const d = runDiff(summary({ shape: [1, 2], plain: 2 }), summary({ shape: 5, plain: 3 }));
    expect(d.funnel.shape).toEqual({ a: 0, b: 5, delta: 5 });
    expect(d.funnel.plain).toEqual({ a: 2, b: 3, delta: 1 });
  });

  test("the Lorenz curve and a non-finite reading do not poison the diff", () => {
    const d = runDiff(summary({ bad: Number.NaN }), summary({ bad: 4 }));
    expect(d.fairness.lorenz).toBeUndefined();
    expect(d.fairness.gini).toEqual({ a: 0.1, b: 0.1, delta: 0 });
    expect(d.funnel.bad).toEqual({ a: 0, b: 4, delta: 4 });
  });
});
