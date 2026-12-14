import { describe, expect, test } from "vitest";
import { venueCostFitsTier } from "../src/humanVector.ts";

describe("venueCostFitsTier price tiers", () => {
  test("a fractional or out-of-range price tier fits no budget tier", () => {
    expect(venueCostFitsTier("free", 0.5)).toBe(false);
    expect(venueCostFitsTier("moderate", 1.5)).toBe(false);
    expect(venueCostFitsTier("high", 2.5)).toBe(false);
    expect(venueCostFitsTier("unconstrained", Number.NaN)).toBe(false);
    expect(venueCostFitsTier("unconstrained", Number.POSITIVE_INFINITY)).toBe(false);
    expect(venueCostFitsTier("unconstrained", 5)).toBe(false);
    expect(venueCostFitsTier("free", -1)).toBe(false);
  });

  test("canonical price tiers still fit by rank", () => {
    expect(venueCostFitsTier("free", 0)).toBe(true);
    expect(venueCostFitsTier("free", 1)).toBe(false);
    expect(venueCostFitsTier("low", 1)).toBe(true);
    expect(venueCostFitsTier("moderate", 2)).toBe(true);
    expect(venueCostFitsTier("moderate", 3)).toBe(false);
    expect(venueCostFitsTier("unconstrained", 4)).toBe(true);
  });
});
