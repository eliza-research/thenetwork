import { describe, expect, test } from "vitest";
import { EXTRA_JOURNEY_STYLES, JOURNEY_STYLES, PRIVATE_DISCLOSURES } from "../src/taxonomy.ts";

describe("sim-taxonomy-disclosures-styles-frozen", () => {
  test("sim-taxonomy-disclosures-styles-frozen", () => {
    expect(Object.isFrozen(PRIVATE_DISCLOSURES)).toBe(true); expect(Object.isFrozen(EXTRA_JOURNEY_STYLES)).toBe(true); expect(Object.isFrozen(JOURNEY_STYLES)).toBe(true);
    expect(PRIVATE_DISCLOSURES.length).toBeGreaterThan(0); expect(JOURNEY_STYLES).toContain("terse");
  });
});
