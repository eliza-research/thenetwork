import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
describe("extractTagsDeterministic third-party partner", () => {
  test("partner and roommate interests are not the member's", () => {
    const ctx = { lane: "Friend", isMinor: false } as const;
    expect(extractTagsDeterministic("my partner loves rock climbing", ctx).tags.some(t => t.tagId === "interest:climbing")).toBe(false);
    expect(extractTagsDeterministic("my roommate loves rock climbing", ctx).tags.some(t => t.tagId === "interest:climbing")).toBe(false);
    expect(extractTagsDeterministic("I love rock climbing", ctx).tags.some(t => t.tagId === "interest:climbing")).toBe(true);
  });
});
