import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-private-key-underscore-suffix", () => {
  test("harness-isolated-env-private-key-underscore-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SHADOWPOCKET_PRIVATE_KEY: "x", QUIETDRAWER_PRIVATE_KEY: "x", VEILEDLOCKER_PRIVATE_KEY: "x", SHROUDEDCHEST_PRIVATE_KEY: "x", CLOAKEDCABINET_PRIVATE_KEY: "x" }); expect(env.SHADOWPOCKET_PRIVATE_KEY).toBeUndefined(); expect(env.QUIETDRAWER_PRIVATE_KEY).toBeUndefined(); expect(env.VEILEDLOCKER_PRIVATE_KEY).toBeUndefined(); expect(env.SHROUDEDCHEST_PRIVATE_KEY).toBeUndefined(); expect(env.CLOAKEDCABINET_PRIVATE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRIVATE_KEY: "x" }).NEW_VENDOR_PRIVATE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRIVATE_KEYARY: "x" }).NEW_VENDOR_PRIVATE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PRIVATE_KEY: "x" }).PRIVATE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_private_key: "x" }).vendor_private_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPRIVATE_KEY: "x" }).MYPRIVATE_KEY).toBe("x");
  });
});
