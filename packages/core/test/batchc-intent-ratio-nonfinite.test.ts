import { describe, expect, it } from "vitest";
import { computeUnfulfilledDemandRatio } from "../src/analytics/intent-taxonomy.ts";

describe("computeUnfulfilledDemandRatio non-finite counts", () => {
  it("returns a finite ratio instead of NaN or Infinity", () => {
    expect(computeUnfulfilledDemandRatio(Number.NaN, 2)).toBe(0);
    expect(computeUnfulfilledDemandRatio(10, Number.NaN)).toBe(10);
    expect(computeUnfulfilledDemandRatio(Number.POSITIVE_INFINITY, 1)).toBe(0);
    expect(computeUnfulfilledDemandRatio(10, Number.POSITIVE_INFINITY)).toBe(10);
  });
  it("still computes ordinary ratios", () => {
    expect(computeUnfulfilledDemandRatio(10, 4)).toBe(2.5);
    expect(computeUnfulfilledDemandRatio(3, 0)).toBe(3);
    expect(computeUnfulfilledDemandRatio(-1, 2)).toBe(0);
  });
});
