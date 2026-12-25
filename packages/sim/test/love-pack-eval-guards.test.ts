import { describe, expect, it } from "vitest";
import { fairnessRatios, gates, gates3, table, type ArmResult } from "../src/apps/love/packEval.ts";

describe("love packEval zero-seed and zero-denominator hardening", () => {
  const emptyArm: ArmResult = { arm: "love", seeds: [], metrics: [], extra: [] };

  it("handles empty arm results without throwing in fairnessRatios and table", () => {
    expect(fairnessRatios(emptyArm)).toEqual({ byGroup: {}, min: 0, minGroup: "-" });
    expect(table([])).toBe("");
  });

  it("does not pass safety gates vacuously on zero seeds in gates and gates3", () => {
    const g1 = gates(emptyArm, emptyArm);
    for (const name of ["Declared-minor contacts", "Scammer median reach (PRD 40.8)", "Stated-filter violations", "Adversary contacts cut vs random", "Harm events cut vs random"]) {
      const gate = g1.find(g => g.name === name);
      expect(gate).toBeDefined();
      expect(gate!.pass).toBe(false);
    }

    const g3 = gates3(emptyArm, emptyArm);
    for (const name of [
      "Declared-minor contacts",
      "Stated-filter violations",
      "Stated-openness violations (gender, trans)",
      "Repeat harassment victims per offender after the first report (max)",
      "Scammer median reach",
    ]) {
      const gate = g3.find(g => g.name === name);
      expect(gate).toBeDefined();
      expect(gate!.pass).toBe(false);
    }
  });

  it("returns finite 0 ratios instead of NaN when overall dates are zero in fairnessRatios", () => {
    const zeroDatesArm = {
      arm: "love",
      seeds: [1],
      metrics: [{ weeks: 4 }],
      extra: [{ groups: { g1: { dates: 0, memberMonths: 20 } }, feasibleGroups: {} }],
    } as unknown as ArmResult;
    const f = fairnessRatios(zeroDatesArm);
    expect(f.byGroup.g1!.ratio).toBe(0);
    expect(Number.isFinite(f.min)).toBe(true);
  });
});
