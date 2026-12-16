import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-access-key-suffix", () => {
  test("harness-isolated-env-access-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", GATEHOUSE_ACCESS_KEY: "x", TURNSTILE_ACCESS_KEY: "x", KEYCARD_ACCESS_KEY: "x", DOORWAY_ACCESS_KEY: "x", ENTRYWAY_ACCESS_KEY: "x" }); expect(env.GATEHOUSE_ACCESS_KEY).toBeUndefined(); expect(env.TURNSTILE_ACCESS_KEY).toBeUndefined(); expect(env.KEYCARD_ACCESS_KEY).toBeUndefined(); expect(env.DOORWAY_ACCESS_KEY).toBeUndefined(); expect(env.ENTRYWAY_ACCESS_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ACCESS_KEY: "x" }).NEW_VENDOR_ACCESS_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ACCESS_KEYARY: "x" }).NEW_VENDOR_ACCESS_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ACCESS_KEY: "x" }).ACCESS_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_access_key: "x" }).vendor_access_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYACCESS_KEY: "x" }).MYACCESS_KEY).toBe("x");
  });
});
