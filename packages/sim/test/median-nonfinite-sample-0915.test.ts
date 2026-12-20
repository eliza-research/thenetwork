import { describe, expect, test } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

describe("median with non-finite samples", () => {
  test("only finite samples count", () => {
    expect(medianOrNull([1, Number.NaN, 3])).toBe(2);
    expect(medianOrNull([1, Number.POSITIVE_INFINITY, 3])).toBe(2);
    expect(median([5, Number.NEGATIVE_INFINITY, 1, 3])).toBe(3);
  });
  test("no finite sample is no median", () => {
    expect(medianOrNull([Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
    expect(median([Number.NaN], 7)).toBe(7);
    expect(median([5, 1, 3])).toBe(3);
  });
});
