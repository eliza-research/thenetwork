import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";

const run = (id: string, top: { participants: string[] }[]) => ({
  id, at: 0, engineVersion: "v1", proposals: top.length,
  funnel: {}, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, fairness: {}, top,
}) as never;

describe("runDiff top configurations", () => {
  test("participant ids containing commas do not collide with a different set", () => {
    const d = runDiff(run("a", [{ participants: ["a,b", "c"] }]), run("b", [{ participants: ["a", "b,c"] }]));
    expect(d.top.added).toHaveLength(1);
    expect(d.top.removed).toHaveLength(1);
    expect(d.top.kept).toBe(0);
  });

  test("the same set in another order is still kept", () => {
    const d = runDiff(run("a", [{ participants: ["c", "a,b"] }]), run("b", [{ participants: ["a,b", "c"] }]));
    expect(d.top.added).toEqual([]);
    expect(d.top.removed).toEqual([]);
    expect(d.top.kept).toBe(1);
  });
});
