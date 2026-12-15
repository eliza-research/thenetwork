import { describe, expect, it } from "vitest";
import { runDiff } from "../src/runDiff.ts";

type Summary = Parameters<typeof runDiff>[0];

const summary = (id: string, tops: string[][]): Summary =>
  ({
    id,
    at: 0,
    engineVersion: "engine-v1",
    proposals: tops.length,
    funnel: {},
    byGenerator: {},
    proposalsByGenerator: {},
    rejectedBy: {},
    fairness: {},
    top: tops.map((participants, i) => ({
      key: `${id}-${i}`,
      generator: i % 2 ? "second" : "first",
      participants,
      score: 1,
      eligible: true,
      selected: false,
    })),
  }) as unknown as Summary;

describe("runDiff top configurations", () => {
  it("counts a configuration found by two generators once", () => {
    const a = summary("a", [["m1", "m2"], ["m2", "m1"], ["m3", "m4"]]);
    const b = summary("b", [["m2", "m1"], ["m1", "m2"], ["m5", "m6"], ["m6", "m5"]]);
    const diff = runDiff(a, b);
    expect(diff.top.kept).toBe(1);
    expect(diff.top.added.map(t => [...t.participants].sort())).toEqual([["m5", "m6"]]);
    expect(diff.top.removed.map(t => [...t.participants].sort())).toEqual([["m3", "m4"]]);
  });
});
