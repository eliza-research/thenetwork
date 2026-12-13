import { describe, expect, test } from "vitest";
import { getIntentTaxonomy, INTENT_TAXONOMY } from "../src/analytics/intent-taxonomy.ts";

describe("INTENT_TAXONOMY freeze", () => {
  test("the taxonomy, its entries and nested lists are frozen", () => {
    expect(Object.isFrozen(INTENT_TAXONOMY)).toBe(true);
    expect(Object.isFrozen(INTENT_TAXONOMY[0])).toBe(true);
    expect(Object.isFrozen(INTENT_TAXONOMY[0]!.keywords)).toBe(true);
    expect(() => (INTENT_TAXONOMY[0] as { teenEligible: boolean }).teenEligible = true).toThrow();
    expect(getIntentTaxonomy("money_work")?.teenEligible).toBe(false);
  });
});
