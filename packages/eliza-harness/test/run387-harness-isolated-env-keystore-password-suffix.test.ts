import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-keystore-password-suffix", () => {
  test("harness-isolated-env-keystore-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", OAKVAULT_KEYSTORE_PASSWORD: "x", IRONCHEST_KEYSTORE_PASSWORD: "x", BRASSLOCKER_KEYSTORE_PASSWORD: "x", STONEKEEP_KEYSTORE_PASSWORD: "x", CEDARSAFE_KEYSTORE_PASSWORD: "x" }); expect(env.OAKVAULT_KEYSTORE_PASSWORD).toBeUndefined(); expect(env.IRONCHEST_KEYSTORE_PASSWORD).toBeUndefined(); expect(env.BRASSLOCKER_KEYSTORE_PASSWORD).toBeUndefined(); expect(env.STONEKEEP_KEYSTORE_PASSWORD).toBeUndefined(); expect(env.CEDARSAFE_KEYSTORE_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_KEYSTORE_PASSWORD: "x" }).NEW_VENDOR_KEYSTORE_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_KEYSTORE_PASSWORDARY: "x" }).NEW_VENDOR_KEYSTORE_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", KEYSTORE_PASSWORD: "x" }).KEYSTORE_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_keystore_password: "x" }).vendor_keystore_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYKEYSTORE_PASSWORD: "x" }).MYKEYSTORE_PASSWORD).toBe("x");
  });
});
