import { describe, expect, test } from "vitest";
import { HOME_ENTRY_PATTERNS, SAFETY_RISK_PATTERNS } from "../src/filters.ts";

describe("safety/home-entry pattern lists freeze", () => {
  test("both pattern lists are frozen", () => {
    expect(Object.isFrozen(SAFETY_RISK_PATTERNS)).toBe(true);
    expect(Object.isFrozen(HOME_ENTRY_PATTERNS)).toBe(true);
    expect(() => (SAFETY_RISK_PATTERNS as string[]).length = 0).toThrow();
    expect(SAFETY_RISK_PATTERNS.length).toBeGreaterThan(0);
    expect(HOME_ENTRY_PATTERNS.length).toBeGreaterThan(0);
  });
});
