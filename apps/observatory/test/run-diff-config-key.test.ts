import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const summary = (over: Record<string, unknown>): EngineRunSummary =>
  ({
    id: "run",
    at: 0,
    engineVersion: "test",
    proposals: 0,
    funnel: {},
    byGenerator: {},
    proposalsByGenerator: {},
    rejectedBy: {},
    fairness: { lorenz: [] },
    top: [],
    ...over,
  }) as unknown as EngineRunSummary;

const top = (participants: string[]) => [{ participants }];

describe("runDiff configuration identity", () => {
  test("participant sets that comma-join to the same string are different configurations", () => {
    const a = summary({ top: top(["a,b", "c"]) });
    const b = summary({ top: top(["a", "b,c"]) });
    const diff = runDiff(a, b);
    expect(diff.top.kept).toBe(0);
    expect(diff.top.added).toHaveLength(1);
    expect(diff.top.removed).toHaveLength(1);
  });

  test("the same participant set in another order, or with a duplicate, is kept", () => {
    const a = summary({ top: top(["a", "b"]) });
    expect(runDiff(a, summary({ top: top(["b", "a"]) })).top.kept).toBe(1);
    expect(runDiff(a, summary({ top: top(["a", "a", "b"]) })).top.kept).toBe(1);
  });
});

describe("runDiff non-finite counts", () => {
  test("NaN and Infinity read as absent instead of poisoning the delta", () => {
    const a = summary({ funnel: { selected: Number.NaN }, fairness: { gini: 0.5, lorenz: [] } });
    const b = summary({ funnel: { selected: 5 }, fairness: { gini: Number.POSITIVE_INFINITY, lorenz: [] } });
    const diff = runDiff(a, b);
    expect(diff.funnel.selected).toEqual({ a: 0, b: 5, delta: 5 });
    expect(diff.fairness.gini).toEqual({ a: 0.5, b: 0, delta: -0.5 });
  });

  test("ordinary and missing counts are unchanged", () => {
    const diff = runDiff(summary({ byGenerator: { x: 0.1234567 } }), summary({ byGenerator: { x: 0.2, y: 3 } }));
    expect(diff.byGenerator.x?.delta).toBe(0.076543);
    expect(diff.byGenerator.y).toEqual({ a: 0, b: 3, delta: 3 });
  });
});
