import { describe, expect, test } from "vitest";
import { TIER2_PROTECTED_PATH_PATTERNS } from "../src/services/corp-evolution.ts";

describe("tier-2 protected path patterns freeze", () => {
  test("the pattern list is frozen", () => {
    expect(Object.isFrozen(TIER2_PROTECTED_PATH_PATTERNS)).toBe(true);
    expect(() => (TIER2_PROTECTED_PATH_PATTERNS as RegExp[]).length = 0).toThrow();
    expect(TIER2_PROTECTED_PATH_PATTERNS.length).toBeGreaterThan(0);
  });
});
