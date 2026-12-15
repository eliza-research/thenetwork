import { describe, expect, test } from "vitest";
import { spendTierRank, venueCostFitsTier } from "../src/humanVector.ts";

describe("eng-spend-tier-unknown", () => {
  test("eng-spend-tier-unknown", () => {
    expect(spendTierRank("unknown" as never)).toBe(0);
    expect(venueCostFitsTier("unknown" as never, 4)).toBe(false);
    expect(spendTierRank("luxury" as never)).toBe(4);
    expect(spendTierRank("moderate")).toBe(2);
  });
});
