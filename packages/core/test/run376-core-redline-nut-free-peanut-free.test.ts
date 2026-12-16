import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-nut-free-peanut-free", () => {
  test("core-redline-nut-free-peanut-free", () => {
    expect(extractMemberRedLines([], ["nut_free"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["peanut_free"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
