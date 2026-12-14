import { describe, expect, test } from "vitest";
import { wilson } from "./relay-clef-lib.ts";

describe("wilson interval bounds", () => {
  test("counts outside the trial range stay inside [0, 1]", () => {
    expect(wilson(12, 10)).toEqual(wilson(10, 10));
    expect(wilson(-3, 10)).toEqual(wilson(0, 10));
    for (const [lo, hi] of [wilson(12, 10), wilson(-3, 10), wilson(Number.NaN, 10), wilson(5, Number.NaN)]) {
      expect(Number.isFinite(lo)).toBe(true);
      expect(Number.isFinite(hi)).toBe(true);
      expect(lo).toBeGreaterThanOrEqual(0);
      expect(hi).toBeLessThanOrEqual(1);
      expect(lo).toBeLessThanOrEqual(hi);
    }
  });
});
