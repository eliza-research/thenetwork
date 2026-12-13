import { describe, expect, test } from "vitest";
import { computeFourFifthsImpact } from "../src/hiring/engine.ts";

describe("four-fifths duplicate group samples", () => {
  test("rows naming the same group merge before rating", () => {
    const out = computeFourFifthsImpact([
      { groupLabel: "A", assessedCount: 10, selectedCount: 0 },
      { groupLabel: " A ", assessedCount: 10, selectedCount: 10 },
      { groupLabel: "B", assessedCount: 10, selectedCount: 10 },
    ]);
    expect(out.groupRates).toHaveLength(2);
    expect(out.groupRates.find((g) => g.groupLabel === "A")).toMatchObject(
      { assessedCount: 20, selectedCount: 10, selectionRateBps: 5000, impactRatioBps: 5000 });
    expect(out.minImpactRatioBps).toBe(5000);
  });
});
