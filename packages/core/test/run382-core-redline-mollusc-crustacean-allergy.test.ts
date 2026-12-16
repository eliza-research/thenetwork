import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-mollusc-crustacean-allergy", () => {
  test("core-redline-mollusc-crustacean-allergy", () => {
    expect(extractMemberRedLines([], ["mollusc_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["crustacean_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
