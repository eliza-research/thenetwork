import { describe, expect, test } from "vitest";
import { CORE_INTENT_LANES, EXTENSIBLE_INTENT_LANES } from "../src/analytics/intent-taxonomy.ts";

describe("intent lane lists freeze", () => {
  test("both lane lists are frozen", () => {
    expect(Object.isFrozen(CORE_INTENT_LANES)).toBe(true);
    expect(Object.isFrozen(EXTENSIBLE_INTENT_LANES)).toBe(true);
    expect(() => (CORE_INTENT_LANES as unknown as string[]).push("money_work")).toThrow();
    expect(CORE_INTENT_LANES).toContain("money_work");
    expect(EXTENSIBLE_INTENT_LANES).toContain("peon_gigs");
  });
});
