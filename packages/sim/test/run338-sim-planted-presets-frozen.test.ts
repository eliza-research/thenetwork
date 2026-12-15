import { describe, expect, test } from "vitest";
import { PLANTED_DEFAULTS, PLANTED_LANES, PLANTED_UTILITY, PLANTED_WORLDS } from "../src/planted.ts";

describe("sim-planted-presets-frozen", () => {
  test("sim-planted-presets-frozen", () => {
    expect(Object.isFrozen(PLANTED_LANES)).toBe(true); expect(Object.isFrozen(PLANTED_WORLDS)).toBe(true); expect(Object.isFrozen(PLANTED_UTILITY)).toBe(true); expect(Object.isFrozen(PLANTED_DEFAULTS)).toBe(true); expect(Object.isFrozen(PLANTED_DEFAULTS.circleSize)).toBe(true);
    expect(PLANTED_LANES).toContain("Date"); expect(PLANTED_UTILITY.freeGap).toBe(5);
  });
});
