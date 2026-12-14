import { describe, expect, test } from "vitest";
import { DEFAULT_RICHNESS_MIX, RICHNESS_TIERS } from "../src/sources.ts";

describe("sim richness freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(RICHNESS_TIERS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_RICHNESS_MIX)).toBe(true);
    expect(() => (DEFAULT_RICHNESS_MIX as Record<string, number>).rich = 1).toThrow();
    expect(DEFAULT_RICHNESS_MIX.minimal).toBe(0.15);
  });
});
