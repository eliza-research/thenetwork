import { describe, expect, test } from "vitest";
import { skillFirstPerson } from "../src/packs/network/vocabulary.ts";

describe("eng-skill-first-person-prototype", () => {
  test("eng-skill-first-person-prototype", () => {
    expect(skillFirstPerson("constructor tools")).not.toContain("function"); expect(skillFirstPerson("Plays chess")).toBe("I play chess");
    expect(skillFirstPerson("plays chess")).toBe("I play chess");
  });
});
