import { describe, expect, test } from "vitest";
import { HUMOR_REGISTERS, SPEND_TIERS, spendTierIndex } from "../src/strata-shared.ts";

describe("sim-strata-vocab-lists-frozen", () => {
  test("sim-strata-vocab-lists-frozen", () => {
    expect(Object.isFrozen(HUMOR_REGISTERS)).toBe(true); expect(Object.isFrozen(SPEND_TIERS)).toBe(true);
    expect(spendTierIndex("free")).toBe(0); expect(HUMOR_REGISTERS).toContain("dry_ironic");
  });
});
