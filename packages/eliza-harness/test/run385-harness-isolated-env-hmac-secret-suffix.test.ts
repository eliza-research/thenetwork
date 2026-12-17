import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-hmac-secret-suffix", () => {
  test("harness-isolated-env-hmac-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SEALEDENVELOPE_HMAC_SECRET: "x", SIGNETRING_HMAC_SECRET: "x", CIPHERWHEEL_HMAC_SECRET: "x", CODEBOOK_HMAC_SECRET: "x", LOCKEDDRAWER_HMAC_SECRET: "x" }); expect(env.SEALEDENVELOPE_HMAC_SECRET).toBeUndefined(); expect(env.SIGNETRING_HMAC_SECRET).toBeUndefined(); expect(env.CIPHERWHEEL_HMAC_SECRET).toBeUndefined(); expect(env.CODEBOOK_HMAC_SECRET).toBeUndefined(); expect(env.LOCKEDDRAWER_HMAC_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_HMAC_SECRET: "x" }).NEW_VENDOR_HMAC_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_HMAC_SECRETARY: "x" }).NEW_VENDOR_HMAC_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", HMAC_SECRET: "x" }).HMAC_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_hmac_secret: "x" }).vendor_hmac_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYHMAC_SECRET: "x" }).MYHMAC_SECRET).toBe("x");
  });
});
