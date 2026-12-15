import { describe, expect, test } from "vitest";
import { CORE_INTENT_LANES, EXTENSIBLE_INTENT_LANES } from "../src/analytics/intent-taxonomy.ts";

describe("core-intent-lanes-frozen", () => {
  test("core-intent-lanes-frozen", () => {
    { expect(Object.isFrozen(CORE_INTENT_LANES)).toBe(true); expect(Object.isFrozen(EXTENSIBLE_INTENT_LANES)).toBe(true); expect(() => (CORE_INTENT_LANES as string[]).push("bogus_lane")).toThrow(); }
    { expect(CORE_INTENT_LANES).toContain("money_work"); expect(EXTENSIBLE_INTENT_LANES).toContain("mentorship_mastery"); }
  });
});
