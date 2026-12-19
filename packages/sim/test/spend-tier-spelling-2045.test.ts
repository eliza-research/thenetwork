import { describe, expect, test } from "vitest";
import { spendTierIndex, type SpendComfortTier } from "../src/strata-shared.ts";

describe("spendTierIndex spelling", () => {
  test("a padded or capitalised tier reads as that tier", () => {
    expect(spendTierIndex(" High " as SpendComfortTier)).toBe(3);
    expect(spendTierIndex("FREE" as SpendComfortTier)).toBe(0);
    expect(spendTierIndex("Unconstrained" as SpendComfortTier)).toBe(4);
  });

  test("canonical tiers and the unknown fallback are unchanged", () => {
    expect(spendTierIndex("free")).toBe(0);
    expect(spendTierIndex("moderate")).toBe(2);
    expect(spendTierIndex("luxury" as SpendComfortTier)).toBe(2);
  });
});
