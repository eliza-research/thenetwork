import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-wheat-mustard-allergy", () => {
  test("core-redline-wheat-mustard-allergy", () => {
    expect(extractMemberRedLines([], ["wheat_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["mustard_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
