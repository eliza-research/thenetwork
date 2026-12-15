import { describe, expect, test } from "vitest";
import { DEFAULT_RICHNESS_MIX } from "../src/sources.ts";

describe("sim-richness-mix-frozen", () => {
  test("sim-richness-mix-frozen", () => {
    { expect(Object.isFrozen(DEFAULT_RICHNESS_MIX)).toBe(true); expect(() => { (DEFAULT_RICHNESS_MIX as Record<string, number>).minimal = 1; }).toThrow(); }
    { expect(DEFAULT_RICHNESS_MIX.minimal).toBe(0.15); }
  });
});
