import { describe, expect, test } from "vitest";
import { computeFourFifthsImpact } from "../src/hiring/engine.ts";

describe("corp-four-fifths-fractional-counts", () => {
  test("corp-four-fifths-fractional-counts", () => {
    expect(computeFourFifthsImpact([{ groupLabel: "a", assessedCount: 2.5, selectedCount: 1.5 }]).groupRates).toEqual([]);
    expect(computeFourFifthsImpact([{ groupLabel: "  ", assessedCount: 10, selectedCount: 5 }]).groupRates).toEqual([]);
    expect(computeFourFifthsImpact([{ groupLabel: "a", assessedCount: 10, selectedCount: 5 }]).minImpactRatioBps).toBe(10_000);
  });
});
