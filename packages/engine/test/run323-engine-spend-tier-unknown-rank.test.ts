import { describe, expect, test } from "vitest";
import { spendTierRank, venueCostFitsTier } from "../src/humanVector.ts";

describe("engine-spend-tier-unknown-rank", () => {
  test("engine-spend-tier-unknown-rank", () => {
    expect(spendTierRank(" Free " as never)).toBe(0);
    expect(spendTierRank("luxury" as never)).toBe(0);
    expect(spendTierRank("unconstrained")).toBe(4);
    expect(venueCostFitsTier("luxury" as never, 4)).toBe(false);
  });
});
