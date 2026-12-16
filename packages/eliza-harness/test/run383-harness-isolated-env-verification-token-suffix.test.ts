import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-verification-token-suffix", () => {
  test("harness-isolated-env-verification-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", NOTARYSTAMP_VERIFICATION_TOKEN: "x", WAXSEAL_VERIFICATION_TOKEN: "x", FINGERPRINT_VERIFICATION_TOKEN: "x", WATERMARK_VERIFICATION_TOKEN: "x", HOLOGRAM_VERIFICATION_TOKEN: "x" }); expect(env.NOTARYSTAMP_VERIFICATION_TOKEN).toBeUndefined(); expect(env.WAXSEAL_VERIFICATION_TOKEN).toBeUndefined(); expect(env.FINGERPRINT_VERIFICATION_TOKEN).toBeUndefined(); expect(env.WATERMARK_VERIFICATION_TOKEN).toBeUndefined(); expect(env.HOLOGRAM_VERIFICATION_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VERIFICATION_TOKEN: "x" }).NEW_VENDOR_VERIFICATION_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VERIFICATION_TOKENARY: "x" }).NEW_VENDOR_VERIFICATION_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", VERIFICATION_TOKEN: "x" }).VERIFICATION_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_verification_token: "x" }).vendor_verification_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYVERIFICATION_TOKEN: "x" }).MYVERIFICATION_TOKEN).toBe("x");
  });
});
