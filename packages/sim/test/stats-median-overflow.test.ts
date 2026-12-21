import { describe, expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

describe("medianOrNull at extreme magnitudes", () => {
  test("two huge equal values median to themselves, not infinity", () => {
    expect(medianOrNull([1e308, 1e308])).toBe(1e308);
    expect(medianOrNull([-1e308, -1e308])).toBe(-1e308);
    expect(median([1e308, 1e308])).toBe(1e308);
  });
  test("opposite extremes and ordinary values are unchanged", () => {
    expect(medianOrNull([-1e308, 1e308])).toBe(0);
    expect(medianOrNull([1, 4])).toBe(2.5);
    expect(medianOrNull([3, 1, 2])).toBe(2);
    expect(medianOrNull([])).toBeNull();
  });
});
