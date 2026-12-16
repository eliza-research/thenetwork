import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-allergy-friendly-allergen-free", () => {
  test("core-redline-allergy-friendly-allergen-free", () => {
    expect(extractMemberRedLines([], ["allergy_friendly"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["allergen_free"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
