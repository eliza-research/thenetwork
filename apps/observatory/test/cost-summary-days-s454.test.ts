import { describe, expect, test } from "vitest";
import { costSummaryDays } from "../src/ops.ts";

describe("costSummaryDays", () => {
  test.each([undefined, Number.NaN, Number.POSITIVE_INFINITY])(
    "a malformed day count %j reads as the default window", (days) => {
      expect(costSummaryDays(days)).toBe(14);
    });

  test("a fractional count is whole days, clamped to the window", () => {
    expect(costSummaryDays(2.9)).toBe(2);
    expect(costSummaryDays(0)).toBe(1);
    expect(costSummaryDays(365)).toBe(90);
    expect(costSummaryDays(14)).toBe(14);
  });
});
