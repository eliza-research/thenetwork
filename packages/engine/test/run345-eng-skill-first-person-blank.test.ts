import { describe, expect, test } from "vitest";
import { skillFirstPerson } from "../src/packs/network/vocabulary.ts";

describe("eng-skill-first-person-blank", () => {
  test("eng-skill-first-person-blank", () => {
    expect(skillFirstPerson("  ")).toBe("I'm a member");
    expect(skillFirstPerson(" plays chess ")).toBe("I play chess");
    expect(skillFirstPerson("plays chess")).toBe("I play chess");
  });
});
