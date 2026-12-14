import { describe, expect, test } from "vitest";
import { REVIEW_REASONS, STAFF_ROLES } from "../src/types.ts";

describe("review reasons/staff roles", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REVIEW_REASONS)).toBe(true);
    expect(Object.isFrozen(STAFF_ROLES)).toBe(true);
  });
});
