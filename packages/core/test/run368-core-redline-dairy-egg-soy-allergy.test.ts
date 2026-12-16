import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-dairy-egg-soy-allergy", () => {
  test("core-redline-dairy-egg-soy-allergy", () => {
    expect(extractMemberRedLines([], ["dairy_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["egg_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["soy_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
