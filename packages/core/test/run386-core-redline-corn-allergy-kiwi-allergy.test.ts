import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-corn-allergy-kiwi-allergy", () => {
  test("core-redline-corn-allergy-kiwi-allergy", () => {
    expect(extractMemberRedLines([], ["corn_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["kiwi_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
