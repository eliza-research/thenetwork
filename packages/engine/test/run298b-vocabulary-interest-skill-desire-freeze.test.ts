import { describe, expect, test } from "vitest";
import { ALL_DESIRES, ALL_INTERESTS, ALL_SKILLS, DESIRES, EXTENDED_DESIRES, EXTENDED_INTERESTS, EXTENDED_SKILLS, INTERESTS, SKILLS, skillFirstPerson } from "../src/packs/network/vocabulary.ts";

describe("vocabulary interest/skill/desire freeze", () => {
  test("the lists and entries are frozen", () => {
    for (const list of [INTERESTS, EXTENDED_INTERESTS, ALL_INTERESTS, SKILLS, EXTENDED_SKILLS, ALL_SKILLS, DESIRES, EXTENDED_DESIRES, ALL_DESIRES]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
    expect(ALL_INTERESTS.every((i) => Object.isFrozen(i))).toBe(true);
    expect(ALL_SKILLS.every((s) => Object.isFrozen(s))).toBe(true);
    expect(ALL_DESIRES.every((d) => Object.isFrozen(d) && Object.isFrozen(d.needsSkills) && Object.isFrozen(d.needsInterests))).toBe(true);
    expect(skillFirstPerson("guitar")).toBe("I play guitar");
  });
});
