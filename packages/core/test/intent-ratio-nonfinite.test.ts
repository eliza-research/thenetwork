import { describe, expect, test } from "vitest";
import { computeUnfulfilledDemandRatio } from "../src/analytics/intent-taxonomy.ts";
describe("computeUnfulfilledDemandRatio non-finite inputs", () => {
  test("non-finite inputs fall back to finite defaults", () => {
    expect(computeUnfulfilledDemandRatio(Number.NaN, 2)).toBe(0);
    expect(computeUnfulfilledDemandRatio(Number.POSITIVE_INFINITY, 2)).toBe(0);
    expect(computeUnfulfilledDemandRatio(6, Number.NaN)).toBe(6);
    expect(computeUnfulfilledDemandRatio(6, 2)).toBe(3);
  });
});
