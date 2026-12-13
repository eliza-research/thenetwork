import { describe, expect, test } from "vitest";
import { REVIEW_REASONS, STAFF_ROLES } from "../src/types.ts";

describe("observatory vocabularies", () => {
  test("review reasons and staff roles cannot be mutated through their exports", () => {
    expect(Object.isFrozen(REVIEW_REASONS)).toBe(true);
    expect(Object.isFrozen(STAFF_ROLES)).toBe(true);
    expect(() => {
      (STAFF_ROLES as string[]).push("superuser");
    }).toThrow();
    expect(STAFF_ROLES).toContain("cross_app_safety");
    expect(REVIEW_REASONS).toContain("safety");
  });
});
