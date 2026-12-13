import { describe, expect, test } from "vitest";
import { CANARY_SHAPES, CONTACT_PATTERNS, findContactKinds } from "../src/guard.ts";

describe("guard pattern tables are frozen", () => {
  test("the contact and canary tables cannot be emptied through their exports", () => {
    expect(Object.isFrozen(CONTACT_PATTERNS)).toBe(true);
    expect(Object.isFrozen(CANARY_SHAPES)).toBe(true);
    for (const pattern of CONTACT_PATTERNS) expect(Object.isFrozen(pattern)).toBe(true);
    const count = CONTACT_PATTERNS.length;
    try { (CONTACT_PATTERNS as unknown[]).length = 0; } catch { /* frozen */ }
    expect(CONTACT_PATTERNS).toHaveLength(count);
    expect(findContactKinds("reach me at sam@example.com")).toContain("email");
  });
});
