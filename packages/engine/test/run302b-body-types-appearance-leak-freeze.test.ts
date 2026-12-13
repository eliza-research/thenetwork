import { describe, expect, test } from "vitest";
import { APPEARANCE_LEAK_PATTERNS, appearanceLeak, BODY_TYPES } from "../src/packs/dating/appearance.ts";

describe("body types / appearance leak freeze", () => {
  test("both lists are frozen and the leak check still fires", () => {
    expect(Object.isFrozen(BODY_TYPES)).toBe(true);
    expect(Object.isFrozen(APPEARANCE_LEAK_PATTERNS)).toBe(true);
    expect(() => (APPEARANCE_LEAK_PATTERNS as RegExp[]).length = 0).toThrow();
    expect(appearanceLeak("she is very attractive")).not.toBeNull();
  });
});
