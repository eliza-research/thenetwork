import { describe, expect, test } from "vitest";
import { BOUNDARIES, FIRST_NAMES, JOURNEY_STYLES, LAST_NAMES, PRIVATE_DISCLOSURES } from "../src/taxonomy.ts";

describe("sim taxonomy vocabulary", () => {
  test("the lists cannot be mutated through their exports", () => {
    expect(Object.isFrozen(FIRST_NAMES)).toBe(true);
    expect(Object.isFrozen(LAST_NAMES)).toBe(true);
    expect(Object.isFrozen(PRIVATE_DISCLOSURES)).toBe(true);
    expect(Object.isFrozen(BOUNDARIES)).toBe(true);
    expect(Object.isFrozen(JOURNEY_STYLES)).toBe(true);
    expect(() => {
      (FIRST_NAMES as string[]).length = 0;
    }).toThrow();
    expect(FIRST_NAMES.length).toBeGreaterThan(0);
  });
});
