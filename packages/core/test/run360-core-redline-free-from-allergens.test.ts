import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-free-from-allergens", () => {
  test("core-redline-free-from-allergens", () => {
    { expect(extractMemberRedLines([], ["nut_free"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["dairy_free"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["lactose_intolerant"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["abstinent"]).strictSober).toBe(true); expect(extractMemberRedLines([], ["in_recovery"]).strictSober).toBe(true); }
    { expect(extractMemberRedLines([], ["nut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false); }
  });
});
