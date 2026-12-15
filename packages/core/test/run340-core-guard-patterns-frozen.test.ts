import { describe, expect, test } from "vitest";
import { CANARY_SHAPES, CONTACT_PATTERNS, INTERNAL_RANKING_LEAK_PATTERNS } from "../src/guard.ts";

describe("core-guard-patterns-frozen", () => {
  test("core-guard-patterns-frozen", () => {
    expect(Object.isFrozen(CONTACT_PATTERNS)).toBe(true); expect(Object.isFrozen(CANARY_SHAPES)).toBe(true); expect(Object.isFrozen(INTERNAL_RANKING_LEAK_PATTERNS)).toBe(true);
    expect(CONTACT_PATTERNS.length).toBeGreaterThan(0);
  });
});
