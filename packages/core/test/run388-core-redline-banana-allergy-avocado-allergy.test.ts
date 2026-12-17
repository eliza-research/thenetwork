import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-banana-allergy-avocado-allergy", () => {
  test("core-redline-banana-allergy-avocado-allergy", () => {
    expect(extractMemberRedLines([], ["banana_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["avocado_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
