import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-decryption-key-suffix", () => {
  test("harness-isolated-env-decryption-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", GLYPHWHEEL_DECRYPTION_KEY: "x", ENIGMABOX_DECRYPTION_KEY: "x", RIDDLELOCK_DECRYPTION_KEY: "x", PUZZLEVAULT_DECRYPTION_KEY: "x", SECRETSTAIR_DECRYPTION_KEY: "x" }); expect(env.GLYPHWHEEL_DECRYPTION_KEY).toBeUndefined(); expect(env.ENIGMABOX_DECRYPTION_KEY).toBeUndefined(); expect(env.RIDDLELOCK_DECRYPTION_KEY).toBeUndefined(); expect(env.PUZZLEVAULT_DECRYPTION_KEY).toBeUndefined(); expect(env.SECRETSTAIR_DECRYPTION_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DECRYPTION_KEY: "x" }).NEW_VENDOR_DECRYPTION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DECRYPTION_KEYARY: "x" }).NEW_VENDOR_DECRYPTION_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DECRYPTION_KEY: "x" }).DECRYPTION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_decryption_key: "x" }).vendor_decryption_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDECRYPTION_KEY: "x" }).MYDECRYPTION_KEY).toBe("x");
  });
});
