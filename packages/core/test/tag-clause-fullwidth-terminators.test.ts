import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const ctx = { lane: "Friend", isMinor: false } as const;
const read = (text: string) =>
  extractTagsDeterministic(text, ctx).tags.map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`);

describe("extractTagsDeterministic fullwidth clause terminators", () => {
  test("a negation before a fullwidth full stop does not leak into the next sentence", () => {
    expect(read("I hate bouldering。pottery is fun")).toEqual([
      "interest:bouldering|avoids|hard",
      "interest:ceramics|has|soft",
    ]);
  });
  test("fullwidth exclamation, question and semicolon end the clause like their ASCII forms", () => {
    for (const sep of ["！", "？", "；"]) {
      expect(read(`I hate bouldering${sep}pottery is fun`)).toContain("interest:ceramics|has|soft");
    }
    expect(read("bouldering is a dealbreaker；pottery is fun")).toContain("interest:ceramics|has|soft");
  });
  test("controls: ASCII terminators and a positive first sentence read the same", () => {
    expect(read("I hate bouldering. pottery is fun")).toContain("interest:ceramics|has|soft");
    expect(read("I love bouldering。pottery is fun")).toEqual([
      "interest:bouldering|has|soft",
      "interest:ceramics|has|soft",
    ]);
    expect(read("I hate bouldering。I hate pottery")).toContain("interest:ceramics|avoids|hard");
  });
});
