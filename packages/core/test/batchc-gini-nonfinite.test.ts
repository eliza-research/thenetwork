import { describe, expect, it } from "vitest";
import { gini } from "../src/stats.ts";

describe("gini non-finite input", () => {
  it("ignores NaN, infinite and negative values", () => {
    expect(gini([Number.NaN, 0, 10])).toBe(0.5);
    expect(gini([Number.POSITIVE_INFINITY, 10])).toBe(0);
    expect(gini([-5, 0, 10])).toBe(0.5);
    expect(gini([Number.NaN])).toBe(0);
  });
  it("still measures finite populations", () => {
    expect(gini([0, 10])).toBe(0.5);
    expect(gini([5, 5, 5])).toBe(0);
    expect(gini([])).toBe(0);
  });
});
