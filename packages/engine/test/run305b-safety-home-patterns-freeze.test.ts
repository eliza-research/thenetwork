import { describe, expect, test } from "vitest";
import { HOME_ENTRY_PATTERNS, SAFETY_RISK_PATTERNS } from "../src/filters.ts";

describe("safety/home patterns", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SAFETY_RISK_PATTERNS)).toBe(true);
    expect(Object.isFrozen(HOME_ENTRY_PATTERNS)).toBe(true);
    expect(() => (SAFETY_RISK_PATTERNS as string[]).push("x")).toThrow(TypeError);
    expect(() => (HOME_ENTRY_PATTERNS as string[]).splice(0, 1)).toThrow(TypeError);
  });
});
