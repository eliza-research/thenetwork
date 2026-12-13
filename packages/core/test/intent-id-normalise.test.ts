import { describe, expect, test } from "vitest";
import { getIntentTaxonomy, isKnownDesireLane, resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";
describe("desire lane id normalisation", () => {
  test("padded, capitalised and respelled lane ids resolve", () => {
    expect(getIntentTaxonomy(" Money Work ")?.id).toBe("money_work");
    expect(isKnownDesireLane("MONEY-WORK")).toBe(true);
    expect(resolveDesireLane({ desireId: " Soulmate Dating " })).toBe("soulmate_dating");
    expect(getIntentTaxonomy("not_a_lane")).toBeUndefined();
    expect(isKnownDesireLane("not_a_lane")).toBe(false);
  });
});
