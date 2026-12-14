import { describe, expect, test } from "vitest";
import { computeFourFifthsImpact } from "../src/hiring/engine.ts";

const group = (groupLabel: string, assessedCount: number, selectedCount: number) => ({
  groupLabel,
  assessedCount,
  selectedCount,
});

describe("LL144 impact ratio floor", () => {
  test("a true 79.996% impact ratio does not round up to four-fifths", () => {
    const rows = computeFourFifthsImpact([group("max", 100, 100), group("near", 100_000, 79_996)]);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(7_999);
  });

  test("the floor is exact against a fractional max rate too", () => {
    const rows = computeFourFifthsImpact([group("max", 7, 3), group("near", 70_000, 23_999)]);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(7_999);
  });

  test("an exact four-fifths ratio still reports 8000", () => {
    const rows = computeFourFifthsImpact([group("max", 100, 100), group("exact", 100, 80)]);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(8_000);
  });

  test("the highest-rate group reports 10000 and a zero-selected group 0", () => {
    const rows = computeFourFifthsImpact([group("max", 10, 5), group("zero", 10, 0)]);
    expect(rows.groupRates[0]?.impactRatioBps).toBe(10_000);
    expect(rows.groupRates[1]?.impactRatioBps).toBe(0);
  });

  test("non-integer counts are ineligible instead of throwing in BigInt", () => {
    const rows = computeFourFifthsImpact([
      group("max", 100, 100),
      group("fractional-assessed", 10.5, 5),
      group("fractional-selected", 10, 2.5),
      group("unsafe", Number.MAX_SAFE_INTEGER + 1, 1),
    ]);
    expect(rows.groupRates.map((r) => r.groupLabel)).toEqual(["max"]);
    expect(computeFourFifthsImpact([group("fractional", 10.5, 5)])).toEqual({
      minImpactRatioBps: 0,
      groupRates: [],
    });
  });

  test("no eligible groups yields no rows", () => {
    expect(computeFourFifthsImpact([])).toEqual({ minImpactRatioBps: 0, groupRates: [] });
    expect(computeFourFifthsImpact([group("none", 0, 0)])).toEqual({ minImpactRatioBps: 0, groupRates: [] });
  });
});
