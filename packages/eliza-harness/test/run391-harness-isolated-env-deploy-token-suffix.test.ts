import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-deploy-token-suffix", () => {
  test("harness-isolated-env-deploy-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", RELEASECRANE_DEPLOY_TOKEN: "x", SHIPYARDGATE_DEPLOY_TOKEN: "x", LAUNCHDOCK_DEPLOY_TOKEN: "x", ROLLOUTPIER_DEPLOY_TOKEN: "x", DELIVERYARCH_DEPLOY_TOKEN: "x" }); expect(env.RELEASECRANE_DEPLOY_TOKEN).toBeUndefined(); expect(env.SHIPYARDGATE_DEPLOY_TOKEN).toBeUndefined(); expect(env.LAUNCHDOCK_DEPLOY_TOKEN).toBeUndefined(); expect(env.ROLLOUTPIER_DEPLOY_TOKEN).toBeUndefined(); expect(env.DELIVERYARCH_DEPLOY_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DEPLOY_TOKEN: "x" }).NEW_VENDOR_DEPLOY_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DEPLOY_TOKENARY: "x" }).NEW_VENDOR_DEPLOY_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_TOKEN: "x" }).DEPLOY_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_deploy_token: "x" }).vendor_deploy_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDEPLOY_TOKEN: "x" }).MYDEPLOY_TOKEN).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_TOKENS: "x" }).DEPLOY_TOKENS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_TOKEN_OLD: "x" }).DEPLOY_TOKEN_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_TOKEN_PREV: "x" }).DEPLOY_TOKEN_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_VENDOR_TOKEN: "x" }).DEPLOY_VENDOR_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_TOKEN_FILE: "x" }).DEPLOY_TOKEN_FILE).toBe("x");
  });
});
