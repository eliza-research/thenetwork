import { describe, expect, test } from "vitest";
import { PEON_CANDIDATE_POST_RULES, PEON_CANDIDATE_PRE_RULES, PEON_MEMBER_RULES, PEON_PAIR_RULES } from "../src/packs/business/rules.ts";

describe("peon rule freeze", () => {
  test("rule lists and entries are frozen", () => {
    for (const rules of [PEON_MEMBER_RULES, PEON_PAIR_RULES, PEON_CANDIDATE_PRE_RULES, PEON_CANDIDATE_POST_RULES]) {
      expect(Object.isFrozen(rules)).toBe(true);
    }
    expect(Object.isFrozen(PEON_MEMBER_RULES[0])).toBe(true);
    expect(() => (PEON_MEMBER_RULES as unknown[]).pop()).toThrow();
    expect(PEON_MEMBER_RULES.length).toBeGreaterThan(0);
  });
});
