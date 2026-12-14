import { describe, expect, test } from "vitest";
import { quantile } from "../src/attention.ts";

describe("quantile interpolation bounds", () => {
  test("opposite-sign extremes interpolate without overflowing", () => {
    expect(quantile([-1e308, 1e308], 0.5)).toBe(0);
    expect(quantile([-1e308, 1e308], 0.25)).toBe(-5e307);
    expect(quantile([-1e308, 1e308], 0.75)).toBe(5e307);
  });

  test("same-sign extremes and ordinary samples are unchanged", () => {
    expect(quantile([1e308, 1e308], 0.5)).toBe(1e308);
    expect(quantile([-1e308, -1e308], 0.5)).toBe(-1e308);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([-1e308, 1e308], 0)).toBe(-1e308);
    expect(quantile([-1e308, 1e308], 1)).toBe(1e308);
  });
});
