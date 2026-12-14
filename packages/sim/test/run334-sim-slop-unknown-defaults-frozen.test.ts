import { describe, expect, test } from "vitest";
import { UNKNOWN_DEFAULTS } from "../src/apps/slop/visible.ts";

describe("sim-slop-unknown-defaults-frozen", () => {
  test("sim-slop-unknown-defaults-frozen", () => {
    expect(Object.isFrozen(UNKNOWN_DEFAULTS)).toBe(true);
    expect(UNKNOWN_DEFAULTS.maxMiles).toBe(25); expect(UNKNOWN_DEFAULTS.ageSpread).toBe(7);
  });
});
