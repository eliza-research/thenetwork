import { describe, expect, test } from "vitest";
import { fitLogistic } from "../src/relayClefFit.ts";

describe("fitLogistic input shape", () => {
  test("ragged rows are refused instead of returning NaN weights", () => {
    expect(() => fitLogistic([[0], [1, 2]], [0, 1])).toThrow(RangeError);
    expect(() => fitLogistic([[0], [1]], [0])).toThrow(RangeError);
    expect(() => fitLogistic([[0], [Number.NaN]], [0, 1])).toThrow(RangeError);
  });

  test("a well-formed fit still returns finite weights", () => {
    const fit = fitLogistic([[0], [1]], [0, 1]);
    expect(fit.w).toHaveLength(1);
    expect(Number.isFinite(fit.w[0])).toBe(true);
    expect(Number.isFinite(fit.b)).toBe(true);
  });
});
