import { describe, expect, test } from "vitest";
import { SLOP_CANDIDATE_PRE_RULES } from "../src/packs/dating/rules.ts";

describe("slop candidate rule freeze", () => {
  test("the candidate rule list and entry are frozen", () => {
    expect(Object.isFrozen(SLOP_CANDIDATE_PRE_RULES)).toBe(true);
    expect(Object.isFrozen(SLOP_CANDIDATE_PRE_RULES[0])).toBe(true);
    expect(() => (SLOP_CANDIDATE_PRE_RULES as unknown[]).pop()).toThrow();
    expect(SLOP_CANDIDATE_PRE_RULES[0]!.id).toBe("one_to_one");
  });
});
