import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-keystore-suffix", () => {
  test("harness-isolated-env-keystore-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", STRONGBOX_KEYSTORE: "x", LOCKBOX_KEYSTORE: "x", SAFEDEPOSIT_KEYSTORE: "x", TREASURY_KEYSTORE: "x", RESERVE_KEYSTORE: "x" }); expect(env.STRONGBOX_KEYSTORE).toBeUndefined(); expect(env.LOCKBOX_KEYSTORE).toBeUndefined(); expect(env.SAFEDEPOSIT_KEYSTORE).toBeUndefined(); expect(env.TREASURY_KEYSTORE).toBeUndefined(); expect(env.RESERVE_KEYSTORE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_KEYSTORE: "x" }).NEW_VENDOR_KEYSTORE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_KEYSTOREARY: "x" }).NEW_VENDOR_KEYSTOREARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", KEYSTORE: "x" }).KEYSTORE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_keystore: "x" }).vendor_keystore).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYKEYSTORE: "x" }).MYKEYSTORE).toBe("x");
  });
});
