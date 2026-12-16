import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-celery-lupin-allergy", () => {
  test("core-redline-celery-lupin-allergy", () => {
    expect(extractMemberRedLines([], ["celery_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["lupin_allergy"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["peanut_allergy"]).severeAllergen).toBe(true); expect(extractMemberRedLines([], ["coffee"]).severeAllergen).toBe(false);
  });
});
