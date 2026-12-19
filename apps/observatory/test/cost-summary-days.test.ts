import { describe, expect, test } from "vitest";
import { costSummaryDays } from "../src/ops.ts";

describe("costSummaryDays", () => {
  test("reads the window as whole days within bounds", () => {
    expect(costSummaryDays(undefined)).toBe(14);
    expect(costSummaryDays(7)).toBe(7);
    expect(costSummaryDays(1.9)).toBe(1);
    expect(costSummaryDays(0)).toBe(1);
    expect(costSummaryDays(365)).toBe(90);
    expect(costSummaryDays(Number.NaN)).toBe(14);
    expect(costSummaryDays(Number.POSITIVE_INFINITY)).toBe(14);
  });
});
