import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("extractTagsDeterministic past language", () => {
  it("does not add a language stated only in the past", () => {
    const past = extractTagsDeterministic("I used to speak Spanish", { lane: "Friend", isMinor: false });
    expect(past.tags.some(t => t.tagId === "language:spanish")).toBe(false);
    const formerly = extractTagsDeterministic("I formerly spoke Spanish", { lane: "Friend", isMinor: false });
    expect(formerly.tags.some(t => t.tagId === "language:spanish")).toBe(false);
  });
  it("still adds a present language", () => {
    const now = extractTagsDeterministic("I speak Spanish", { lane: "Friend", isMinor: false });
    expect(now.tags.some(t => t.tagId === "language:spanish")).toBe(true);
  });
});
