import { expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

test("the median of two large same-sign values is finite, not Infinity", () => {
  expect(medianOrNull([1e308, 1e308])).toBe(1e308);
  expect(medianOrNull([-1e308, -1e308])).toBe(-1e308);
  expect(Number.isFinite(median([1e308, 1.5e308]))).toBe(true);
  expect(medianOrNull([-1e308, 1e308])).toBe(0);
});

test("ordinary medians are unchanged", () => {
  expect(medianOrNull([])).toBeNull();
  expect(medianOrNull([3, 1, 2])).toBe(2);
  expect(medianOrNull([4, 1, 3, 2])).toBe(2.5);
  expect(median([], 7)).toBe(7);
});
