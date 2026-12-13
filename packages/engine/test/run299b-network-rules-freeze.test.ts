import { describe, expect, test } from "vitest";
import { NETWORK_CANDIDATE_POST_RULES, NETWORK_CANDIDATE_PRE_RULES, NETWORK_MEMBER_RULES, NETWORK_PAIR_RULES } from "../src/packs/network/rules.ts";

describe("network rule freeze", () => {
  test("rule lists and entries are frozen", () => {
    for (const rules of [NETWORK_MEMBER_RULES, NETWORK_PAIR_RULES, NETWORK_CANDIDATE_PRE_RULES, NETWORK_CANDIDATE_POST_RULES]) {
      expect(Object.isFrozen(rules)).toBe(true);
    }
    expect(Object.isFrozen(NETWORK_MEMBER_RULES[0])).toBe(true);
    expect(() => (NETWORK_PAIR_RULES as unknown[]).pop()).toThrow();
    expect(NETWORK_PAIR_RULES.length).toBeGreaterThan(0);
  });
});
