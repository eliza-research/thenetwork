import { describe, expect, it } from "vitest";
import { skillFirstPerson } from "../src/packs/network/vocabulary.ts";

describe("skillFirstPerson hardening", () => {
  it("guards Object.prototype verb lookups, normalizes whitespace/case, and handles blank tags", () => {
    expect(skillFirstPerson("toString")).toBe("I'm a toString");
    expect(skillFirstPerson("constructor")).toBe("I'm a constructor");
    expect(skillFirstPerson("valueOf")).toBe("I'm a valueOf");
    expect(skillFirstPerson("  Plays   guitar  ")).toBe("I play guitar");
    expect(skillFirstPerson("   ")).toBe("");
    expect(skillFirstPerson("ML engineer")).toBe("I'm an ML engineer");
  });
});
