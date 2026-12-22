import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("extractTagsDeterministic past language", () => {
  it("does not add a language stated only in the past", () => {
    const past = extractTagsDeterministic("I used to speak Spanish", { lane: "Friend", isMinor: false });
    expect(past.tags.some(t => t.tagId === "language:spanish")).toBe(false);
    const formerly = extractTagsDeterministic("I formerly spoke Spanish", { lane: "Friend", isMinor: false });
    expect(formerly.tags.some(t => t.tagId === "language:spanish")).toBe(false);
  });
  it("does not add or avoid a tag stated only in the past", () => {
    for (const text of ["I quit bouldering", "I used to love bouldering", "I no longer go bouldering"]) {
      const past = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
      expect(past.tags.some(t => t.tagId === "interest:bouldering")).toBe(false);
    }
    const present = extractTagsDeterministic("I love bouldering", { lane: "Friend", isMinor: false });
    expect(present.tags.some(t => t.tagId === "interest:bouldering" && t.polarity === "has")).toBe(true);
    const dislike = extractTagsDeterministic("I don't like bouldering", { lane: "Friend", isMinor: false });
    expect(dislike.tags.some(t => t.tagId === "interest:bouldering" && t.polarity === "avoids")).toBe(true);
  });
  it("still adds a present language", () => {
    const now = extractTagsDeterministic("I speak Spanish", { lane: "Friend", isMinor: false });
    expect(now.tags.some(t => t.tagId === "language:spanish")).toBe(true);
  });
});
