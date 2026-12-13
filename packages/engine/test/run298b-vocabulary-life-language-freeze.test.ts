import { describe, expect, test } from "vitest";
import { COMPLEMENTARY_ROLE_PAIRS, CRAFT_GUILDS, HUMOR_REGISTERS, LANGUAGE_CODES, LIFE_STAGES, LIFE_TRANSITIONS } from "../src/packs/network/vocabulary.ts";

describe("vocabulary life/language list freeze", () => {
  test("the lists and role pairs are frozen", () => {
    for (const list of [LIFE_STAGES, HUMOR_REGISTERS, LIFE_TRANSITIONS, CRAFT_GUILDS, LANGUAGE_CODES, COMPLEMENTARY_ROLE_PAIRS]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
    expect(COMPLEMENTARY_ROLE_PAIRS.every((p) => Object.isFrozen(p))).toBe(true);
    expect(LIFE_STAGES).toContain("retired");
    expect(LANGUAGE_CODES).toContain("english");
  });
});
