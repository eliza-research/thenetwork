import { describe, expect, test } from "vitest";
import { datingOptions, SLOP_DEFAULT_OPTIONS } from "../src/packs/dating/options.ts";

describe("datingOptions default sharing", () => {
  test("mutating resolved nested options does not rewrite the defaults", () => {
    const resolved = datingOptions();
    resolved.trust.blockedBy = 999;
    (resolved.safetyCues as string[]).push("safety:injected");
    resolved.widen.miles = 999;
    expect(SLOP_DEFAULT_OPTIONS.trust.blockedBy).toBe(2);
    expect(SLOP_DEFAULT_OPTIONS.safetyCues).not.toContain("safety:injected");
    expect(SLOP_DEFAULT_OPTIONS.widen.miles).toBe(25);
    expect(datingOptions().trust.blockedBy).toBe(2);
  });
  test("overrides still merge", () => {
    const resolved = datingOptions({ trust: { blockedBy: 5 } });
    expect(resolved.trust.blockedBy).toBe(5);
    expect(resolved.trust.noShows).toBe(SLOP_DEFAULT_OPTIONS.trust.noShows);
  });
});
