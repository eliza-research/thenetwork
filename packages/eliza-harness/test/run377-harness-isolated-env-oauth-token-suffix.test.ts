import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-oauth-token-suffix", () => {
  test("harness-isolated-env-oauth-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CLOCKTOWER_OAUTH_TOKEN: "x", BELFRY_OAUTH_TOKEN: "x", SUNDIAL_OAUTH_TOKEN: "x", HOURGLASS_OAUTH_TOKEN: "x", PENDULUM_OAUTH_TOKEN: "x" }); expect(env.CLOCKTOWER_OAUTH_TOKEN).toBeUndefined(); expect(env.BELFRY_OAUTH_TOKEN).toBeUndefined(); expect(env.SUNDIAL_OAUTH_TOKEN).toBeUndefined(); expect(env.HOURGLASS_OAUTH_TOKEN).toBeUndefined(); expect(env.PENDULUM_OAUTH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_OAUTH_TOKEN: "x" }).NEW_VENDOR_OAUTH_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_OAUTH_TOKENARY: "x" }).NEW_VENDOR_OAUTH_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", OAUTH_TOKEN: "x" }).OAUTH_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_oauth_token: "x" }).vendor_oauth_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYOAUTH_TOKEN: "x" }).MYOAUTH_TOKEN).toBe("x");
  });
});
