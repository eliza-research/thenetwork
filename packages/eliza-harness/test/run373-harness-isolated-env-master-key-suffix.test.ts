import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-master-key-suffix", () => {
  test("harness-isolated-env-master-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", KEYSTONE_MASTER_KEY: "x", CAPSTONE_MASTER_KEY: "x", CORNERSTONE_MASTER_KEY: "x", BEDROCK_MASTER_KEY: "x", FOUNDATION_MASTER_KEY: "x" }); expect(env.KEYSTONE_MASTER_KEY).toBeUndefined(); expect(env.CAPSTONE_MASTER_KEY).toBeUndefined(); expect(env.CORNERSTONE_MASTER_KEY).toBeUndefined(); expect(env.BEDROCK_MASTER_KEY).toBeUndefined(); expect(env.FOUNDATION_MASTER_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MASTER_KEY: "x" }).NEW_VENDOR_MASTER_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MASTER_KEYARY: "x" }).NEW_VENDOR_MASTER_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", MASTER_KEY: "x" }).MASTER_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_master_key: "x" }).vendor_master_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYMASTER_KEY: "x" }).MYMASTER_KEY).toBe("x");
  });
});
