import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-activation-key-suffix", () => {
  test("harness-isolated-env-activation-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", COPPERLANTERN_ACTIVATION_KEY: "x", BRASSCOMPASS_ACTIVATION_KEY: "x", IVORYBUTTON_ACTIVATION_KEY: "x", VELVETRIBBON_ACTIVATION_KEY: "x", PEWTERMUG_ACTIVATION_KEY: "x" }); expect(env.COPPERLANTERN_ACTIVATION_KEY).toBeUndefined(); expect(env.BRASSCOMPASS_ACTIVATION_KEY).toBeUndefined(); expect(env.IVORYBUTTON_ACTIVATION_KEY).toBeUndefined(); expect(env.VELVETRIBBON_ACTIVATION_KEY).toBeUndefined(); expect(env.PEWTERMUG_ACTIVATION_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ACTIVATION_KEY: "x" }).NEW_VENDOR_ACTIVATION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ACTIVATION_KEYARY: "x" }).NEW_VENDOR_ACTIVATION_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ACTIVATION_KEY: "x" }).ACTIVATION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_activation_key: "x" }).vendor_activation_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYACTIVATION_KEY: "x" }).MYACTIVATION_KEY).toBe("x");
  });
});
