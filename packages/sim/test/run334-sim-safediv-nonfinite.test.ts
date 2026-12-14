import { describe, expect, test } from "vitest";
import { safeDiv } from "../src/stats.ts";

describe("sim-safediv-nonfinite", () => {
  test("sim-safediv-nonfinite", () => {
    expect(safeDiv(Number.NaN, 2)).toBe(0); expect(safeDiv(1, Number.POSITIVE_INFINITY)).toBe(0); expect(safeDiv(Number.POSITIVE_INFINITY, 2)).toBe(0);
    expect(safeDiv(1, 4)).toBe(0.25); expect(safeDiv(1, 0)).toBe(0); expect(safeDiv(1e308, 1e-308)).toBe(0);
  });
});
