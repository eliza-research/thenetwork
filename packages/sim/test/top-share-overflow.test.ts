import { expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

test("topShare does not overflow on huge finite values", () => {
  expect(topShare([1e308, 1e308], 0.5)).toBeCloseTo(0.5);
  expect(topShare(Array(10).fill(1e308))).toBeCloseTo(0.1);
  expect(topShare([3, 1], 0.5)).toBeCloseTo(0.75);
  expect(topShare([])).toBe(0);
  expect(topShare([0, 0])).toBe(0);
});
