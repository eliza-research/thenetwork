import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
describe("extractTagsDeterministic seeking forms", () => {
  test("searching, hoping for and trying to find read as wants", () => {
    const ctx = { lane: "Friend", isMinor: false } as const;
    for (const text of ["searching for rock climbing", "hoping for rock climbing", "trying to find rock climbing"]) {
      expect(extractTagsDeterministic(text, ctx).tags.find(t => t.tagId === "interest:climbing")?.polarity).toBe("wants");
    }
    expect(extractTagsDeterministic("I love rock climbing", ctx).tags.find(t => t.tagId === "interest:climbing")?.polarity).toBe("has");
  });
});
