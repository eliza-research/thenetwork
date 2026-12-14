import { describe, expect, test } from "vitest";
import { HUMOR_REGISTERS, SPEND_TIERS, spendTierIndex } from "../src/strata-shared.ts";

describe("sim-strata-vocab-frozen", () => {
  test("sim-strata-vocab-frozen", () => {
    expect(Object.isFrozen(HUMOR_REGISTERS)).toBe(true); expect(Object.isFrozen(SPEND_TIERS)).toBe(true);
    expect(spendTierIndex("high")).toBe(3);
  });
});
