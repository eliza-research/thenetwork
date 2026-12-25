import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
describe("extractTagsDeterministic third-party family", () => {
  test("girlfriend, boyfriend and family interests are not the member's", () => {
    const ctx = { lane: "Friend", isMinor: false } as const;
    const hasClimbing = (text: string) =>
      extractTagsDeterministic(text, ctx).tags.some(t => t.tagId === "interest:climbing");
    expect(hasClimbing("my girlfriend loves rock climbing")).toBe(false);
    expect(hasClimbing("my boyfriend loves rock climbing")).toBe(false);
    expect(hasClimbing("my son loves rock climbing")).toBe(false);
    expect(hasClimbing("my daughter loves rock climbing")).toBe(false);
    expect(hasClimbing("my grandma loves rock climbing")).toBe(false);
    expect(hasClimbing("I love rock climbing")).toBe(true);
  });
});
