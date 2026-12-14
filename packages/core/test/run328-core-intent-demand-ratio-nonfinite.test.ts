import { describe, expect, test } from "vitest";
import { computeUnfulfilledDemandRatio } from "../src/analytics/intent-taxonomy.ts";

describe("core-intent-demand-ratio-nonfinite", () => {
  test("core-intent-demand-ratio-nonfinite", () => {
    expect(computeUnfulfilledDemandRatio(Number.POSITIVE_INFINITY, 2)).toBe(0); expect(computeUnfulfilledDemandRatio(5, Number.NaN)).toBe(0); expect(computeUnfulfilledDemandRatio(Number.NaN, 2)).toBe(0);
    expect(computeUnfulfilledDemandRatio(10, 4)).toBe(2.5); expect(computeUnfulfilledDemandRatio(3, 0)).toBe(3);
  });
});
