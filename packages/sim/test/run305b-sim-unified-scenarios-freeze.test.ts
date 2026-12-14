import { describe, expect, test } from "vitest";
import { UNIFIED_SCENARIOS } from "../src/scenarios/unified.ts";

describe("unified scenarios", () => {
  test("cannot be mutated through the export", () => {
    expect(UNIFIED_SCENARIOS.length).toBeGreaterThan(0);
    expect(Object.isFrozen(UNIFIED_SCENARIOS)).toBe(true);
    expect(Object.isFrozen(UNIFIED_SCENARIOS[0])).toBe(true);
    expect(() => (UNIFIED_SCENARIOS as unknown[]).push({})).toThrow(TypeError);
  });
});
