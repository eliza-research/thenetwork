import { describe, expect, test } from "vitest";
import { spendTierIndex } from "../src/strata-shared.ts";

describe("spendTierIndex spelling", () => {
  test("case and padding variants read as their tier", () => {
    expect(spendTierIndex("Free" as never)).toBe(0);
    expect(spendTierIndex(" LOW " as never)).toBe(1);
    expect(spendTierIndex("Moderate" as never)).toBe(2);
    expect(spendTierIndex("HIGH" as never)).toBe(3);
    expect(spendTierIndex("Unconstrained" as never)).toBe(4);
  });

  test("canonical tiers and the unknown fallback stay put", () => {
    expect(spendTierIndex("free")).toBe(0);
    expect(spendTierIndex("unconstrained")).toBe(4);
    expect(spendTierIndex("lavish" as never)).toBe(2);
  });
});
