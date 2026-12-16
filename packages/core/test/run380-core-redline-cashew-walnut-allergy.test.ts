import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-cashew-walnut-allergy", () => {
  test("core-redline-cashew-walnut-allergy", () => {
    expect(extractMemberRedLines([], ["cashew_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["walnut_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
