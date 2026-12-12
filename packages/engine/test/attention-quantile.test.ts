import { describe, expect, test } from "vitest";
import { quantile } from "../src/attention.ts";

describe("quantile bounds", () => {
  test("q outside [0,1] clamps to min/max instead of NaN", () => {
    expect(quantile([1, 2, 3], 2)).toBe(3);
    expect(quantile([1, 2, 3], -1)).toBe(1);
    expect(quantile([1, 2, 3], Infinity)).toBeNaN();
    expect(quantile([1, 2, 3], NaN)).toBeNaN();
  });

  test("non-finite samples do not poison the result", () => {
    expect(quantile([1, NaN, 3, Infinity], 0.5)).toBe(2);
    expect(quantile([NaN], 0.5)).toBeNaN();
    expect(quantile([], 0.5)).toBeNaN();
  });

  test("in-range quantiles are unchanged", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([3, 1, 2], 0)).toBe(1);
    expect(quantile([3, 1, 2], 1)).toBe(3);
  });
});
