import { describe, expect, test } from "vitest";
import { runDiff } from "../src/runDiff.ts";
import type { EngineRunSummary } from "../src/types.ts";

const run = (participants: string[][]) => ({
  id: "r", at: 1, engineVersion: "1", proposals: 0,
  funnel: {}, byGenerator: {}, proposalsByGenerator: {}, rejectedBy: {}, fairness: {},
  top: participants.map(p => ({ participants: p })),
}) as unknown as EngineRunSummary;

describe("runDiff configuration identity", () => {
  test("a comma inside a participant id does not merge two configurations", () => {
    const d = runDiff(run([["a,b", "c"]]), run([["a", "b,c"]]));
    expect(d.top.kept).toBe(0);
    expect(d.top.added).toHaveLength(1);
    expect(d.top.removed).toHaveLength(1);
  });
  test("the same participant set in another order is kept", () => {
    const d = runDiff(run([["a", "b"]]), run([["b", "a", "a"]]));
    expect(d.top.kept).toBe(1);
  });
});
