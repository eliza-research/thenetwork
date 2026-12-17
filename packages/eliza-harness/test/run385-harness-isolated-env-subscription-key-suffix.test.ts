import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-subscription-key-suffix", () => {
  test("harness-isolated-env-subscription-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", NEWSPAPERROUND_SUBSCRIPTION_KEY: "x", MAGAZINERACK_SUBSCRIPTION_KEY: "x", POSTALROUTE_SUBSCRIPTION_KEY: "x", MAILBAG_SUBSCRIPTION_KEY: "x", LETTERBOX_SUBSCRIPTION_KEY: "x" }); expect(env.NEWSPAPERROUND_SUBSCRIPTION_KEY).toBeUndefined(); expect(env.MAGAZINERACK_SUBSCRIPTION_KEY).toBeUndefined(); expect(env.POSTALROUTE_SUBSCRIPTION_KEY).toBeUndefined(); expect(env.MAILBAG_SUBSCRIPTION_KEY).toBeUndefined(); expect(env.LETTERBOX_SUBSCRIPTION_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SUBSCRIPTION_KEY: "x" }).NEW_VENDOR_SUBSCRIPTION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SUBSCRIPTION_KEYARY: "x" }).NEW_VENDOR_SUBSCRIPTION_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SUBSCRIPTION_KEY: "x" }).SUBSCRIPTION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_subscription_key: "x" }).vendor_subscription_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSUBSCRIPTION_KEY: "x" }).MYSUBSCRIPTION_KEY).toBe("x");
  });
});
