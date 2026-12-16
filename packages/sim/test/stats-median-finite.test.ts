import { expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats";

test("a non-finite entry does not poison the median of the measured values", () => {
  expect(medianOrNull([1, Number.NaN, 3])).toBe(2);
  expect(medianOrNull([3, Number.POSITIVE_INFINITY, 1, 2])).toBe(2);
  expect(median([Number.NaN])).toBe(0);
  expect(medianOrNull([Number.NaN, Number.NEGATIVE_INFINITY])).toBeNull();
  expect(medianOrNull([1, 2, 3])).toBe(2);
});
