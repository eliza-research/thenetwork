import { describe, expect, test } from "vitest";
import { VESTING_HOLD_MS } from "../src/antifraud.ts";

describe("VESTING_HOLD_MS freeze", () => {
  test("the hold table is frozen", () => {
    expect(Object.isFrozen(VESTING_HOLD_MS)).toBe(true);
    expect(() => (VESTING_HOLD_MS as { tier1: number }).tier1 = 0).toThrow();
    expect(VESTING_HOLD_MS.tier1).toBe(14 * 86_400_000);
    expect(VESTING_HOLD_MS.tier3OrganicAnchor).toBe(48 * 3_600_000);
  });
});
