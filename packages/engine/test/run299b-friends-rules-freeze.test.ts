import { describe, expect, test } from "vitest";
import { FRIENDS_CANDIDATE_POST_RULES, FRIENDS_CANDIDATE_PRE_RULES, friendsMemberRules, friendsPairRules } from "../src/packs/friendship/rules.ts";

describe("friends rule freeze", () => {
  test("cached member/pair rules and candidate rules are frozen", () => {
    expect(Object.isFrozen(friendsMemberRules())).toBe(true);
    expect(Object.isFrozen(friendsPairRules())).toBe(true);
    expect(Object.isFrozen(friendsMemberRules()[0])).toBe(true);
    expect(Object.isFrozen(FRIENDS_CANDIDATE_PRE_RULES)).toBe(true);
    expect(Object.isFrozen(FRIENDS_CANDIDATE_POST_RULES)).toBe(true);
    expect(() => (friendsMemberRules() as unknown[]).pop()).toThrow();
    expect(friendsMemberRules().some(r => r.id === "romance_excluded")).toBe(true);
  });
});
