import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("extractTagsDeterministic fractional maxTags", () => {
  test("a fractional cap does not admit one tag past the floored bound", () => {
    const text = "I love bouldering and pottery and cinema";
    // Before the fix tags.length < 2.5 admitted all three tags, and
    // tags.length < 1.5 admitted two.
    expect(extractTagsDeterministic(text, { lane: "Friend", isMinor: false, maxTags: 2.5 }).tags.length).toBe(2);
    expect(extractTagsDeterministic(text, { lane: "Friend", isMinor: false, maxTags: 1.5 }).tags.length).toBe(1);
  });
  test("an integer cap is unchanged", () => {
    const text = "I love bouldering and pottery and cinema";
    expect(extractTagsDeterministic(text, { lane: "Friend", isMinor: false, maxTags: 2 }).tags.length).toBe(2);
  });
});
