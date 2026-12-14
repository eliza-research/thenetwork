import { describe, expect, test } from "vitest";
import { computeFourFifthsImpact } from "../src/hiring/engine.ts";

describe("computeFourFifthsImpact repeated groups", () => {
  test("rows for one group aggregate before its rate is computed", () => {
    const r = computeFourFifthsImpact([
      { groupLabel: "a", assessedCount: 10, selectedCount: 9 },
      { groupLabel: "a", assessedCount: 10, selectedCount: 1 },
      { groupLabel: "b", assessedCount: 10, selectedCount: 10 },
    ]);
    expect(r.groupRates).toHaveLength(2);
    expect(r.groupRates[0]).toMatchObject({ groupLabel: "a", assessedCount: 20, selectedCount: 10, selectionRateBps: 5000, impactRatioBps: 5000 });
    expect(r.minImpactRatioBps).toBe(5000);
  });
  test("distinct groups and invalid rows are unchanged", () => {
    const r = computeFourFifthsImpact([
      { groupLabel: "a", assessedCount: 10, selectedCount: 5 },
      { groupLabel: "b", assessedCount: 10, selectedCount: 10 },
      { groupLabel: "c", assessedCount: 10, selectedCount: 11 },
    ]);
    expect(r.groupRates.map(g => g.groupLabel)).toEqual(["a", "b"]);
    expect(r.minImpactRatioBps).toBe(5000);
    expect(computeFourFifthsImpact([])).toEqual({ minImpactRatioBps: 0, groupRates: [] });
  });
});
