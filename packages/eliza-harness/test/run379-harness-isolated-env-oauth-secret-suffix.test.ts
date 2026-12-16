import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-oauth-secret-suffix", () => {
  test("harness-isolated-env-oauth-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", HANDSHAKE_OAUTH_SECRET: "x", INTRODUCER_OAUTH_SECRET: "x", GATEPASS_OAUTH_SECRET: "x", VISITORBADGE_OAUTH_SECRET: "x", ESCORT_OAUTH_SECRET: "x" }); expect(env.HANDSHAKE_OAUTH_SECRET).toBeUndefined(); expect(env.INTRODUCER_OAUTH_SECRET).toBeUndefined(); expect(env.GATEPASS_OAUTH_SECRET).toBeUndefined(); expect(env.VISITORBADGE_OAUTH_SECRET).toBeUndefined(); expect(env.ESCORT_OAUTH_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_OAUTH_SECRET: "x" }).NEW_VENDOR_OAUTH_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_OAUTH_SECRETARY: "x" }).NEW_VENDOR_OAUTH_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", OAUTH_SECRET: "x" }).OAUTH_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_oauth_secret: "x" }).vendor_oauth_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYOAUTH_SECRET: "x" }).MYOAUTH_SECRET).toBe("x");
  });
});
