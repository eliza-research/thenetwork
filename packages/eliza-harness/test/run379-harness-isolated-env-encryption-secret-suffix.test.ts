import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-encryption-secret-suffix", () => {
  test("harness-isolated-env-encryption-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CIPHERWHEEL_ENCRYPTION_SECRET: "x", CODEBOOK_ENCRYPTION_SECRET: "x", ENIGMAROTOR_ENCRYPTION_SECRET: "x", SCRAMBLER_ENCRYPTION_SECRET: "x", KEYWHEEL_ENCRYPTION_SECRET: "x" }); expect(env.CIPHERWHEEL_ENCRYPTION_SECRET).toBeUndefined(); expect(env.CODEBOOK_ENCRYPTION_SECRET).toBeUndefined(); expect(env.ENIGMAROTOR_ENCRYPTION_SECRET).toBeUndefined(); expect(env.SCRAMBLER_ENCRYPTION_SECRET).toBeUndefined(); expect(env.KEYWHEEL_ENCRYPTION_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ENCRYPTION_SECRET: "x" }).NEW_VENDOR_ENCRYPTION_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ENCRYPTION_SECRETARY: "x" }).NEW_VENDOR_ENCRYPTION_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ENCRYPTION_SECRET: "x" }).ENCRYPTION_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_encryption_secret: "x" }).vendor_encryption_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYENCRYPTION_SECRET: "x" }).MYENCRYPTION_SECRET).toBe("x");
  });
});
