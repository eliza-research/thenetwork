import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-sulphite-sulfite-allergy", () => {
  test("core-redline-sulphite-sulfite-allergy", () => {
    expect(extractMemberRedLines([], ["sulphite_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["sulfite_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
