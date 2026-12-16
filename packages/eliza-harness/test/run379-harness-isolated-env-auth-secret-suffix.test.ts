import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-auth-secret-suffix", () => {
  test("harness-isolated-env-auth-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BADGEREADER_AUTH_SECRET: "x", TURNSTILEARM_AUTH_SECRET: "x", KEYCARD_AUTH_SECRET: "x", FOBREADER_AUTH_SECRET: "x", ENTRYLOG_AUTH_SECRET: "x" }); expect(env.BADGEREADER_AUTH_SECRET).toBeUndefined(); expect(env.TURNSTILEARM_AUTH_SECRET).toBeUndefined(); expect(env.KEYCARD_AUTH_SECRET).toBeUndefined(); expect(env.FOBREADER_AUTH_SECRET).toBeUndefined(); expect(env.ENTRYLOG_AUTH_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_AUTH_SECRET: "x" }).NEW_VENDOR_AUTH_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_AUTH_SECRETARY: "x" }).NEW_VENDOR_AUTH_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", AUTH_SECRET: "x" }).AUTH_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_auth_secret: "x" }).vendor_auth_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYAUTH_SECRET: "x" }).MYAUTH_SECRET).toBe("x");
  });
});
