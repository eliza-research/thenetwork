import { describe, expect, test } from "vitest";
import { skillFirstPerson } from "../src/packs/network/vocabulary.ts";
describe("skillFirstPerson tag normalisation", () => {
  test("padded and capitalised tags resolve, blank tag falls back", () => {
    expect(skillFirstPerson(" Guitar ")).toBe("I play guitar");
    expect(skillFirstPerson("GUITAR")).toBe("I play guitar");
    expect(skillFirstPerson("   ")).toBe("I'm a member");
    expect(skillFirstPerson("guitar")).toBe("I play guitar");
  });
});
