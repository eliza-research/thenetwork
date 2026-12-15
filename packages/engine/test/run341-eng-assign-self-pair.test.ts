import { describe, expect, test } from "vitest";
import { ProjectedSlopAssignmentRun } from "../src/packs/dating/assign.ts";

describe("eng-assign-self-pair", () => {
  test("eng-assign-self-pair", () => {
    const run = new ProjectedSlopAssignmentRun();
    expect(run.apply({ type: "configureAssignment", totalRounds: 1, baseRounds: 1 })).toBe(true);
    expect(run.apply({ type: "openRound" })).toBe(true);
    expect(run.canReserve("a|a", "a", "a", true)).toBe(false);
    expect(run.apply({ type: "reservePair", pairKey: "a|a", memberA: "a", memberB: "a", withinBackupDegree: true })).toBe(false);
    expect(run.proposedCount).toBe(0); expect(run.countOf("a")).toBe(0);
    expect(run.apply({ type: "reservePair", pairKey: "a|b", memberA: "a", memberB: "b", withinBackupDegree: true })).toBe(true);
  });
});
