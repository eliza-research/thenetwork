import { describe, expect, it } from "vitest";
import { safeDiv } from "../src/stats.ts";

describe("safeDiv non-finite input", () => {
  it("returns 0 instead of NaN or Infinity", () => {
    expect(safeDiv(Number.NaN, 2)).toBe(0);
    expect(safeDiv(Number.POSITIVE_INFINITY, 2)).toBe(0);
    expect(safeDiv(1, Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeDiv(1, Number.NaN)).toBe(0);
  });
  it("returns 0 when finite inputs overflow to a non-finite quotient", () => {
    expect(safeDiv(1e308, 1e-308)).toBe(0);
    expect(safeDiv(-1e308, 1e-308)).toBe(0);
  });
  it("still divides ordinary values and guards a zero denominator", () => {
    expect(safeDiv(6, 3)).toBe(2);
    expect(safeDiv(1, 0)).toBe(0);
    expect(safeDiv(1, -2)).toBe(0);
  });
});
