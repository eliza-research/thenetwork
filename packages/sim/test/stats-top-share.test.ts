import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("topShare", () => {
  test("ordinary populations are unchanged", () => {
    expect(topShare([])).toBe(0);
    expect(topShare([0, 0])).toBe(0);
    expect(topShare(Array(10).fill(1))).toBeCloseTo(0.1);
    expect(topShare([4, 3, 2, 1], 0.5)).toBeCloseTo(0.7);
    expect(topShare([10])).toBe(1);
  });

  test("huge finite values do not overflow the sum", () => {
    expect(topShare([1e308, 1e308])).toBe(0.5);
    expect(topShare(Array(20).fill(1e308))).toBeCloseTo(0.1);
  });

  test("negative and non-finite entries are not part of the population", () => {
    expect(topShare([-5, 10])).toBe(1);
    expect(topShare([10, -5, Number.NaN])).toBe(1);
    expect(topShare([0, 10, Number.POSITIVE_INFINITY])).toBe(1);
    expect(topShare([Number.NaN])).toBe(0);
    expect(topShare([-1, -2])).toBe(0);
  });
});
