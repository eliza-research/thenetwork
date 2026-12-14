import { describe, expect, test } from "vitest";
import { ADVERSARY_KINDS, FRIENDS_DEFAULTS, UNIVERSAL } from "../src/apps/friends/persona.ts";

describe("sim friends adversary/defaults freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ADVERSARY_KINDS)).toBe(true);
    expect(Object.isFrozen(FRIENDS_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(FRIENDS_DEFAULTS.adversaryShares)).toBe(true);
    expect(() => (FRIENDS_DEFAULTS as { minorShare: number }).minorShare = 0).toThrow();
    expect(() => (UNIVERSAL as Set<string>).add("bar_crawl")).toThrow();
    expect(ADVERSARY_KINDS).toContain("age_liar");
    expect(UNIVERSAL.has("coffee_crawl")).toBe(true);
  });
});
