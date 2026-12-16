import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-auth-token-suffix", () => {
  test("harness-isolated-env-auth-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", EMBERGLOW_AUTH_TOKEN: "x", ASHWOOD_AUTH_TOKEN: "x", CINDERPATH_AUTH_TOKEN: "x", CHARCOAL_AUTH_TOKEN: "x", KINDLING_AUTH_TOKEN: "x" }); expect(env.EMBERGLOW_AUTH_TOKEN).toBeUndefined(); expect(env.ASHWOOD_AUTH_TOKEN).toBeUndefined(); expect(env.CINDERPATH_AUTH_TOKEN).toBeUndefined(); expect(env.CHARCOAL_AUTH_TOKEN).toBeUndefined(); expect(env.KINDLING_AUTH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_AUTH_TOKEN: "x" }).NEW_VENDOR_AUTH_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_AUTH_TOKENARY: "x" }).NEW_VENDOR_AUTH_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", AUTH_TOKEN: "x" }).AUTH_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_auth_token: "x" }).vendor_auth_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYAUTH_TOKEN: "x" }).MYAUTH_TOKEN).toBe("x");
  });
});
