import { describe, expect, test } from "vitest";
import { quantile } from "../src/attention.ts";

describe("quantile huge spread", () => {
  test("the median of opposite huge samples is zero, not Infinity", () => {
    expect(quantile([-1e308, 1e308], 0.5)).toBe(0);
    expect(quantile([1e308, -1e308], 0.25)).toBe(-5e307);
  });

  test("ordinary samples interpolate as before", () => {
    expect(quantile([0, 10], 0.5)).toBe(5);
    expect(quantile([1, 2, 3], 1)).toBe(3);
  });
});
