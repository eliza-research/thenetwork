import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";

const run = (id: string, funnel: Record<string, number>) => ({
  id, at: 0, engineVersion: "v1", proposals: 0,
  funnel, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, fairness: {}, top: [],
}) as never;

describe("runDiff with a malformed metric", () => {
  test("a NaN or infinite metric does not poison the delta", () => {
    const d = runDiff(run("a", { proposed: Number.NaN, accepted: 3 }), run("b", { proposed: 5, accepted: Number.POSITIVE_INFINITY }));
    expect(d.funnel.proposed).toEqual({ a: 0, b: 5, delta: 5 });
    expect(d.funnel.accepted).toEqual({ a: 3, b: 0, delta: -3 });
  });
  test("real metrics still diff as before", () => {
    expect(runDiff(run("a", { proposed: 2 }), run("b", { proposed: 5 })).funnel.proposed)
      .toEqual({ a: 2, b: 5, delta: 3 });
  });
});
