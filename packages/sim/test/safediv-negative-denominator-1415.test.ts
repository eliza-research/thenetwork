import { describe, expect, test } from "vitest";
import { safeDiv } from "../src/stats.ts";

describe("safeDiv", () => {
  test("a negative denominator divides instead of reading as zero", () => {
    expect(safeDiv(6, -2)).toBe(-3);
    expect(safeDiv(-6, -2)).toBe(3);
    expect(safeDiv(6, 2)).toBe(3);
  });
  test("a zero or non-finite operand still reads as zero", () => {
    expect(safeDiv(6, 0)).toBe(0);
    expect(safeDiv(Number.NaN, 2)).toBe(0);
    expect(safeDiv(6, Number.POSITIVE_INFINITY)).toBe(0);
  });
});
