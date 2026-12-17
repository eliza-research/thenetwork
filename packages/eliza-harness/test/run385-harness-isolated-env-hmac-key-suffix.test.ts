import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-hmac-key-suffix", () => {
  test("harness-isolated-env-hmac-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BRASSKEYRING_HMAC_KEY: "x", IRONPADLOCK_HMAC_KEY: "x", OAKDOORFRAME_HMAC_KEY: "x", STEELHINGE_HMAC_KEY: "x", COPPERLATCH_HMAC_KEY: "x" }); expect(env.BRASSKEYRING_HMAC_KEY).toBeUndefined(); expect(env.IRONPADLOCK_HMAC_KEY).toBeUndefined(); expect(env.OAKDOORFRAME_HMAC_KEY).toBeUndefined(); expect(env.STEELHINGE_HMAC_KEY).toBeUndefined(); expect(env.COPPERLATCH_HMAC_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_HMAC_KEY: "x" }).NEW_VENDOR_HMAC_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_HMAC_KEYARY: "x" }).NEW_VENDOR_HMAC_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", HMAC_KEY: "x" }).HMAC_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_hmac_key: "x" }).vendor_hmac_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYHMAC_KEY: "x" }).MYHMAC_KEY).toBe("x");
  });
});
