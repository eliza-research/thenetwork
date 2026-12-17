import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-encryption-password-suffix", () => {
  test("harness-isolated-env-encryption-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PADLOCKMEADOW_ENCRYPTION_PASSWORD: "x", BOLTEDGATE_ENCRYPTION_PASSWORD: "x", LATCHEDDOOR_ENCRYPTION_PASSWORD: "x", SEALEDWINDOW_ENCRYPTION_PASSWORD: "x", BARREDARCH_ENCRYPTION_PASSWORD: "x" }); expect(env.PADLOCKMEADOW_ENCRYPTION_PASSWORD).toBeUndefined(); expect(env.BOLTEDGATE_ENCRYPTION_PASSWORD).toBeUndefined(); expect(env.LATCHEDDOOR_ENCRYPTION_PASSWORD).toBeUndefined(); expect(env.SEALEDWINDOW_ENCRYPTION_PASSWORD).toBeUndefined(); expect(env.BARREDARCH_ENCRYPTION_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ENCRYPTION_PASSWORD: "x" }).NEW_VENDOR_ENCRYPTION_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ENCRYPTION_PASSWORDARY: "x" }).NEW_VENDOR_ENCRYPTION_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ENCRYPTION_PASSWORD: "x" }).ENCRYPTION_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_encryption_password: "x" }).vendor_encryption_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYENCRYPTION_PASSWORD: "x" }).MYENCRYPTION_PASSWORD).toBe("x");
  });
});
