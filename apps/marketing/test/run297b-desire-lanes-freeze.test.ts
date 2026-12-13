import { describe, expect, test } from "vitest";
import { CORE_DESIRE_LANES, DESIRE_LANE_REGISTRY, EXTENSIBLE_DESIRE_LANES, getDesireLane } from "../src/desire-lanes.ts";

describe("marketing desire lanes", () => {
  test("the lane lists and registry specs cannot be mutated through their exports", () => {
    expect(Object.isFrozen(CORE_DESIRE_LANES)).toBe(true);
    expect(Object.isFrozen(EXTENSIBLE_DESIRE_LANES)).toBe(true);
    expect(Object.isFrozen(DESIRE_LANE_REGISTRY)).toBe(true);
    const spec = DESIRE_LANE_REGISTRY.money_work!;
    expect(Object.isFrozen(spec)).toBe(true);
    expect(Object.isFrozen(spec.compatibleAppIds)).toBe(true);
    expect(() => {
      (spec as { minPaidMarketingAge: number }).minPaidMarketingAge = 13;
    }).toThrow();
    expect(getDesireLane("money_work")?.minPaidMarketingAge).toBe(18);
  });
});
