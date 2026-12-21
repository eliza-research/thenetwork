import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";

const run = (top: { participants: string[] }[]) => ({
  id: "r", at: 0, engineVersion: "v", proposals: 0,
  funnel: {}, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, fairness: {}, top,
}) as never;

describe("runDiff top configurations", () => {
  test("the same participant set is kept, however often a member is listed", () => {
    const d = runDiff(run([{ participants: ["m1", "m2"] }]), run([{ participants: ["m2", "m1", "m1"] }]));
    expect(d.top).toEqual({ added: [], removed: [], kept: 1 });
  });
  test("different participant sets are added and removed", () => {
    const d = runDiff(run([{ participants: ["m1", "m2"] }]), run([{ participants: ["m1", "m3"] }]));
    expect(d.top.added).toHaveLength(1);
    expect(d.top.removed).toHaveLength(1);
    expect(d.top.kept).toBe(0);
  });
});
