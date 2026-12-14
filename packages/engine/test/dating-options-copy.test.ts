import { describe, expect, test } from "vitest";
import { datingOptions, SLOP_DEFAULT_OPTIONS } from "../src/packs/dating/options.ts";

describe("datingOptions copies", () => {
  test("mutating a returned options object does not change the defaults", () => {
    const first = datingOptions();
    (first.safetyCues as string[]).push("safety:injected");
    first.trust.blockedBy = 99;
    const second = datingOptions();
    expect(second.safetyCues).toEqual(SLOP_DEFAULT_OPTIONS.safetyCues);
    expect(second.safetyCues).not.toContain("safety:injected");
    expect(second.trust.blockedBy).toBe(2);
  });

  test("mutating an override array after the call does not change the result", () => {
    const cues = ["safety:custom"];
    const opts = datingOptions({ safetyCues: cues, trust: { blockedBy: 5 } });
    cues.push("safety:late");
    expect(opts.safetyCues).toEqual(["safety:custom"]);
    expect(opts.trust.blockedBy).toBe(5);
    expect(opts.trust.noShows).toBe(SLOP_DEFAULT_OPTIONS.trust.noShows);
  });
});
