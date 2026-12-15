import { describe, expect, test } from "vitest";
import { DEFAULT_RICHNESS_MIX, DISCOVERABLE_SOURCES, MINOR_ALLOWED_SOURCES, RICHNESS_TIERS, SOURCE_KINDS, SOURCE_LABEL } from "../src/sources.ts";

describe("sim-source-vocab-frozen", () => {
  test("sim-source-vocab-frozen", () => {
    expect(Object.isFrozen(RICHNESS_TIERS)).toBe(true); expect(Object.isFrozen(DEFAULT_RICHNESS_MIX)).toBe(true); expect(Object.isFrozen(SOURCE_KINDS)).toBe(true); expect(Object.isFrozen(DISCOVERABLE_SOURCES)).toBe(true); expect(Object.isFrozen(SOURCE_LABEL)).toBe(true);
    expect(RICHNESS_TIERS).toContain("rich"); expect(SOURCE_LABEL.gmail).toBe("Gmail");
    expect(() => (MINOR_ALLOWED_SOURCES as Set<string>).add("gmail")).toThrow(); expect(MINOR_ALLOWED_SOURCES.has("gmail" as never)).toBe(false); expect(MINOR_ALLOWED_SOURCES.has("github" as never)).toBe(true);
  });
});
