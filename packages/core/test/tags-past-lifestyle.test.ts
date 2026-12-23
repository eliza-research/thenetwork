import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("extractTagsDeterministic past lifestyle", () => {
  it("does not add a lifestyle stated only in the past", () => {
    for (const text of ["I used to be vegan", "I am an ex-vegan", "formerly vegan"]) {
      const result = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(result.tags.some(t => t.tagId === "lifestyle:vegan"), text).toBe(false);
    }
    for (const text of ["I am an ex-smoker", "formerly a smoker", "I used to be a smoker"]) {
      const result = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(result.tags.some(t => t.tagId === "lifestyle:smokes"), text).toBe(false);
    }
  });

  it("still adds a present lifestyle", () => {
    const vegan = extractTagsDeterministic("I am vegan", { lane: "Friend", isMinor: false });
    expect(vegan.tags.some(t => t.tagId === "lifestyle:vegan" && t.polarity === "has")).toBe(true);
    const smoker = extractTagsDeterministic("I am a smoker", { lane: "Friend", isMinor: false });
    expect(smoker.tags.some(t => t.tagId === "lifestyle:smokes" && t.polarity === "has")).toBe(true);
  });

  it("a stray ex earlier in the clause does not suppress a present lifestyle", () => {
    for (const text of ["my ex and i are vegan", "ex chef turned vegan"]) {
      const result = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(
        result.tags.some(t => t.tagId === "lifestyle:vegan" && t.polarity === "has"),
        text,
      ).toBe(true);
    }
  });

  it("past language control stays empty", () => {
    const past = extractTagsDeterministic("I used to speak Spanish", { lane: "Friend", isMinor: false });
    expect(past.tags.some(t => t.tagId === "language:spanish")).toBe(false);
  });
});
