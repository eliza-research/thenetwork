import { describe, expect, test } from "vitest";
import { LOVE_DEFAULT_OPTIONS, loveOptions } from "../src/packs/love/options.ts";

describe("loveOptions defaults isolation", () => {
  test("mutating one call's nested options does not rewrite the defaults", () => {
    const first = loveOptions();
    first.trust.enabled = false;
    first.congestion.debtCap = 99;
    (first.safetyCues as string[]).push("safety:extra");
    const second = loveOptions();
    expect(second.trust.enabled).toBe(true);
    expect(second.congestion.debtCap).toBe(LOVE_DEFAULT_OPTIONS.congestion.debtCap);
    expect(second.safetyCues).toEqual(LOVE_DEFAULT_OPTIONS.safetyCues);
    expect(second.trust).not.toBe(LOVE_DEFAULT_OPTIONS.trust);
  });
  test("overrides still merge over the defaults", () => {
    const o = loveOptions({ trust: { blockedBy: 5 } });
    expect(o.trust.blockedBy).toBe(5);
    expect(o.trust.enabled).toBe(true);
  });
});
