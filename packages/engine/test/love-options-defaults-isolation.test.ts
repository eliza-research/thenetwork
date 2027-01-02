import { describe, expect, test } from "vitest";
import { LOVE_DEFAULT_OPTIONS, loveOptions } from "../src/packs/love/options.ts";

describe("loveOptions defaults isolation", () => {
  test("mutating a returned options object does not rewrite the defaults", () => {
    const opts = loveOptions();
    opts.trust.enabled = false;
    opts.congestion.debtCap = 99;
    (opts.safetyCues as string[]).push("safety:extra");
    expect(LOVE_DEFAULT_OPTIONS.trust.enabled).toBe(true);
    expect(LOVE_DEFAULT_OPTIONS.congestion.debtCap).toBe(3);
    expect(LOVE_DEFAULT_OPTIONS.safetyCues).not.toContain("safety:extra");
    const again = loveOptions();
    expect(again.trust.enabled).toBe(true);
    expect(again.safetyCues).toEqual(LOVE_DEFAULT_OPTIONS.safetyCues);
  });

  test("a partial override still merges and copies untouched branches", () => {
    const opts = loveOptions({ trust: { blockedBy: 5 } });
    expect(opts.trust.blockedBy).toBe(5);
    expect(opts.trust.enabled).toBe(LOVE_DEFAULT_OPTIONS.trust.enabled);
    opts.unknownDefaults.maxMiles = 1;
    expect(LOVE_DEFAULT_OPTIONS.unknownDefaults.maxMiles).toBe(25);
  });
});
