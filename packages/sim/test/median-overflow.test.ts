import { describe, expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

describe("medianOrNull even-count average", () => {
  test("does not overflow for large finite values", () => {
    expect(medianOrNull([1e308, 1e308])).toBe(1e308);
    expect(medianOrNull([-1e308, -1e308])).toBe(-1e308);
    expect(median([Number.MAX_VALUE, Number.MAX_VALUE])).toBe(Number.MAX_VALUE);
  });
  test("preserves the smallest representable values and rounds once", () => {
    const tiny = Number.MIN_VALUE;
    expect(medianOrNull([tiny, tiny])).toBe(tiny);
    expect(medianOrNull([-tiny, -tiny])).toBe(-tiny);
    expect(median([tiny, 2 * tiny])).toBe(2 * tiny);
    expect(median([1, Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE])).toBe(Number.MAX_VALUE);
  });
  test("ordinary medians are unchanged", () => {
    expect(medianOrNull([])).toBeNull();
    expect(medianOrNull([3, 1, 2])).toBe(2);
    expect(medianOrNull([1, 3])).toBe(2);
    expect(medianOrNull([-1e308, 1e308])).toBe(0);
  });
});
