import { describe, expect, it } from "vitest";
import { wilson } from "../evals/relay-clef-lib.ts";

describe("relay wilson interval", () => {
  it("clamps a count outside its total instead of returning NaN bounds", () => {
    expect(wilson(2, 1)).toEqual(wilson(1, 1));
    expect(wilson(-1, 10)).toEqual(wilson(0, 10));
    for (const bound of [...wilson(2, 1), ...wilson(-1, 10)]) expect(Number.isFinite(bound)).toBe(true);
  });

  it("returns the full interval for a missing or non-finite total", () => {
    expect(wilson(1, 0)).toEqual([0, 1]);
    expect(wilson(Number.NaN, 10)).toEqual([0, 1]);
    expect(wilson(1, Number.NaN)).toEqual([0, 1]);
  });

  it("keeps the in-range interval unchanged", () => {
    const [lo, hi] = wilson(5, 10);
    expect(lo).toBeCloseTo(0.2366, 3);
    expect(hi).toBeCloseTo(0.7634, 3);
  });
});
