import { describe, expect, test } from "vitest";
import { median, safeDiv, topShare } from "../src/stats.ts";
describe("sim stats guards", () => {
  test("non-finite values do not poison median or top share", () => {
    expect(median([1, Number.NaN, 3])).toBe(2);
    expect(median([Number.NaN], 7)).toBe(7);
    expect(topShare([10, 30, 60], 2)).toBe(1);
    expect(topShare([10, Number.NaN, 30], Number.NaN)).toBeCloseTo(0.75);
    expect(safeDiv(10, -2)).toBe(0);
    expect(safeDiv(10, 4)).toBe(2.5);
  });
});
