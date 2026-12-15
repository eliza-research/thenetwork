import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-allergen-diet-tokens", () => {
  test("core-redline-allergen-diet-tokens", () => {
    { expect(extractMemberRedLines([], ["coeliac"]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["sesame_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["tree_nut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["plant_based"]).vegan).toBe(true); expect(extractMemberRedLines([], ["female_only"]).womenOnly).toBe(true); expect(extractMemberRedLines([], ["kid_friendly"]).allAgesOnly).toBe(true); }
    { expect(extractMemberRedLines([], ["halal"]).halal).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegan).toBe(false); }
  });
});
