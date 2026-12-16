import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sesame-fish-allergy", () => {
  test("core-redline-sesame-fish-allergy", () => {
    expect(extractMemberRedLines([], ["sesame_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["fish_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
