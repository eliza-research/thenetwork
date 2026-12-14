import { describe, expect, test } from "vitest";
import { SLOT_DAY, SLOTS, SLOP_DEFAULTS } from "../src/apps/slop/persona.ts";

describe("slop slots/defaults", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SLOTS)).toBe(true);
    expect(Object.isFrozen(SLOT_DAY)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULTS.adversaryShares)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULTS.richnessMix)).toBe(true);
  });
});
