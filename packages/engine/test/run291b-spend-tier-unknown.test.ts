import { describe, expect, it } from "vitest";
import { spendTierRank, venueCostFitsTier } from "../src/humanVector.ts";

describe("spendTierRank unknown tier", () => {
  it("ranks unknown below free and keeps named tiers", () => {
    expect(spendTierRank("unknown-tier" as never)).toBe(-1);
    expect(venueCostFitsTier("unknown-tier" as never, 0)).toBe(false);
    expect(spendTierRank("free")).toBe(0);
    expect(spendTierRank("unconstrained")).toBe(4);
    expect(venueCostFitsTier("unconstrained", 4)).toBe(true);
  });
});
