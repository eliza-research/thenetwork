import { describe, expect, it } from "vitest";
import { computeFourFifthsImpact } from "../src/hiring/engine.ts";

describe("computeFourFifthsImpact count validation", () => {
  it("an infinite-count group does not NaN the whole audit", () => {
    const out = computeFourFifthsImpact([
      { groupLabel: "a", assessedCount: 100, selectedCount: 50 },
      { groupLabel: "b", assessedCount: Infinity, selectedCount: Infinity },
      { groupLabel: "c", assessedCount: 10.5, selectedCount: 5 },
    ]);
    expect(out.groupRates.map(g => g.groupLabel)).toEqual(["a"]);
    expect(out.minImpactRatioBps).toBe(10_000);
    expect(Number.isFinite(out.minImpactRatioBps)).toBe(true);
  });
  it("ordinary groups still compute the impact ratio", () => {
    const out = computeFourFifthsImpact([
      { groupLabel: "a", assessedCount: 100, selectedCount: 50 },
      { groupLabel: "b", assessedCount: 100, selectedCount: 25 },
    ]);
    expect(out.minImpactRatioBps).toBe(5_000);
  });
});
