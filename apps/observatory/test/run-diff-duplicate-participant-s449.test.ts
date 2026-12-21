import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";

const run = (id: string, top: { participants: string[] }[]) => ({
  id, at: 0, engineVersion: "v1", proposals: top.length,
  funnel: {}, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, fairness: {}, top,
}) as never;

describe("runDiff top configurations", () => {
  test("a participant listed twice is the same configuration as listed once", () => {
    const d = runDiff(run("a", [{ participants: ["a", "a", "b"] }]), run("b", [{ participants: ["b", "a"] }]));
    expect(d.top.added).toEqual([]);
    expect(d.top.removed).toEqual([]);
    expect(d.top.kept).toBe(1);
  });
});
