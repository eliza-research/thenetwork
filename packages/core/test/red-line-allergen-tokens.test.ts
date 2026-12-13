import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines allergen tokens", () => {
  it("reads the common allergen tokens as severe", () => {
    for (const token of ["egg_allergy", "dairy allergy", "soy_allergy", "sesame_allergy", "fish_allergy", "tree_nut_allergy"]) {
      expect(extractMemberRedLines([], [token]).severeAllergen).toBe(true);
    }
    expect(extractMemberRedLines([], ["nut_allergy"]).severeAllergen).toBe(true);
  });
  it("controls: a bare food word is not an allergy token", () => {
    expect(extractMemberRedLines([], ["egg"]).severeAllergen).toBe(false);
  });
});
