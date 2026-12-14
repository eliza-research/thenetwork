import { describe, expect, test } from "vitest";
import { gini } from "../src/stats.ts";

describe("gini", () => {
  test("ordinary populations are unchanged", () => {
    expect(gini([])).toBe(0);
    expect(gini([0, 0])).toBe(0);
    expect(gini([5, 5, 5])).toBe(0);
    expect(gini([0, 10])).toBe(0.5);
    expect(gini([1, 2, 3, 4])).toBe(0.25);
  });

  test("negative and non-finite entries do not push the coefficient out of range", () => {
    expect(gini([-5, 10])).toBe(0);
    expect(gini([10, -5, Number.NaN])).toBe(0);
    expect(gini([0, 10, Number.POSITIVE_INFINITY])).toBe(0.5);
    expect(gini([Number.NaN])).toBe(0);
    expect(gini([-1, -2])).toBe(0);
  });

  test("huge finite values do not overflow the sum", () => {
    expect(gini([1e308, 1e308])).toBe(0);
    expect(gini([0, 1e308])).toBe(0.5);
  });
});
