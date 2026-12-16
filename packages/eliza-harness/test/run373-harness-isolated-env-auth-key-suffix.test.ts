import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-auth-key-suffix", () => {
  test("harness-isolated-env-auth-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SENTINEL_AUTH_KEY: "x", WATCHTOWER_AUTH_KEY: "x", LIGHTHOUSE_AUTH_KEY: "x", GUARDPOST_AUTH_KEY: "x", OUTPOST_AUTH_KEY: "x" }); expect(env.SENTINEL_AUTH_KEY).toBeUndefined(); expect(env.WATCHTOWER_AUTH_KEY).toBeUndefined(); expect(env.LIGHTHOUSE_AUTH_KEY).toBeUndefined(); expect(env.GUARDPOST_AUTH_KEY).toBeUndefined(); expect(env.OUTPOST_AUTH_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_AUTH_KEY: "x" }).NEW_VENDOR_AUTH_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_AUTH_KEYARY: "x" }).NEW_VENDOR_AUTH_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", AUTH_KEY: "x" }).AUTH_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_auth_key: "x" }).vendor_auth_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYAUTH_KEY: "x" }).MYAUTH_KEY).toBe("x");
  });
});
