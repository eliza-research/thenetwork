import { describe, expect, test } from "vitest";
import { DATE_ACTIVITY_IDS, DEALBREAKER_IDS, HARD_FIELDS, TASTE_DIMS } from "../src/packs/dating/extract.ts";

describe("eng-onboarding-ids-frozen", () => {
  test("eng-onboarding-ids-frozen", () => {
    expect(Object.isFrozen(DEALBREAKER_IDS)).toBe(true);
    expect(Object.isFrozen(DATE_ACTIVITY_IDS)).toBe(true);
    expect(Object.isFrozen(HARD_FIELDS)).toBe(true);
    expect(Object.isFrozen(TASTE_DIMS)).toBe(true);
    expect(DEALBREAKER_IDS).toContain("smoker");
  });
});
