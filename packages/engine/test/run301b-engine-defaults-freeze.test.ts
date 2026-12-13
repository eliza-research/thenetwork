import { describe, expect, test } from "vitest";
import { DEFAULT_ATTENTION, DEFAULT_CONFIG, DEFAULT_PLANS, resolveConfig } from "../src/config.ts";

describe("engine defaults freeze", () => {
  test("the default configs and nested parts are frozen, resolving still works", () => {
    for (const defaults of [DEFAULT_CONFIG, DEFAULT_ATTENTION, DEFAULT_PLANS]) {
      expect(Object.isFrozen(defaults)).toBe(true);
    }
    expect(Object.isFrozen(DEFAULT_CONFIG.cities)).toBe(true);
    expect(Object.isFrozen(DEFAULT_PLANS.size)).toBe(true);
    expect(() => (DEFAULT_CONFIG as { ageMin: number }).ageMin = 0).toThrow();
    expect(DEFAULT_CONFIG.ageMin).toBe(18);
    expect(resolveConfig({}).ageMin).toBe(18);
  });
});
