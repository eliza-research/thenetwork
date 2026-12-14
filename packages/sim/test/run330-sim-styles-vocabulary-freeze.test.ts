import { describe, expect, test } from "vitest";
import { EXTRA_JOURNEY_STYLES, JOURNEY_STYLES, STYLES } from "../src/taxonomy.ts";

describe("sim-styles-vocabulary-freeze", () => {
  test("sim-styles-vocabulary-freeze", () => {
    expect(Object.isFrozen(STYLES)).toBe(true); expect(Object.isFrozen(EXTRA_JOURNEY_STYLES)).toBe(true); expect(Object.isFrozen(JOURNEY_STYLES)).toBe(true); expect(() => { (STYLES as unknown as string[]).push("shouty"); }).toThrow();
    expect(STYLES).toContain("terse"); expect(JOURNEY_STYLES.length).toBe(STYLES.length + EXTRA_JOURNEY_STYLES.length);
  });
});
