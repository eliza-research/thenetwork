import { describe, expect, test } from "vitest";
import { datingOptions, SLOP_DEFAULT_OPTIONS } from "../src/packs/dating/options.ts";

describe("engine-dating-options-defaults-alias", () => {
  test("engine-dating-options-defaults-alias", () => {
    const opts = datingOptions(); opts.trust.enabled = false; opts.safetyCues = [...opts.safetyCues, "x"]; expect(datingOptions().trust.enabled).toBe(true);
    const opts2 = datingOptions(); (opts2.safetyCues as string[]).push("x"); expect(SLOP_DEFAULT_OPTIONS.safetyCues).not.toContain("x");
    expect(datingOptions({ trust: { blockedBy: 5 } }).trust.blockedBy).toBe(5);
    const partial = datingOptions({ trust: { blockedBy: 5 } }); (partial.safetyCues as string[]).push("y"); expect(SLOP_DEFAULT_OPTIONS.safetyCues).not.toContain("y");
  });
});
