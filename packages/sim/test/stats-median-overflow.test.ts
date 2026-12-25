import { describe, expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

describe("median of huge finite values", () => {
  test("an even-count median does not overflow to Infinity", () => {
    expect(medianOrNull([1e308, 1e308])).toBe(1e308);
    expect(medianOrNull([-1e308, -1e308])).toBe(-1e308);
    expect(median([1.5e308, 1.7e308])).toBeCloseTo(1.6e308);
    expect(median([-1.7e308, -1.5e308])).toBeCloseTo(-1.6e308);
  });

  test("ordinary and opposite-sign medians are unchanged", () => {
    expect(medianOrNull([2, 4])).toBe(3);
    expect(medianOrNull([-1e308, 1e308])).toBe(0);
    expect(medianOrNull([3, 1, 2])).toBe(2);
    expect(medianOrNull([])).toBeNull();
  });
});
