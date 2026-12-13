import { describe, expect, test } from "vitest";
import { THEMES } from "../src/testkit.ts";

describe("testkit themes freeze", () => {
  test("the themes, entries and nested lists are frozen", () => {
    expect(Object.isFrozen(THEMES)).toBe(true);
    expect(Object.isFrozen(THEMES[0])).toBe(true);
    expect(Object.isFrozen(THEMES[0]?.interests)).toBe(true);
    expect(() => (THEMES as unknown[]).length = 0).toThrow();
    expect(THEMES.length).toBeGreaterThan(0);
  });
});
