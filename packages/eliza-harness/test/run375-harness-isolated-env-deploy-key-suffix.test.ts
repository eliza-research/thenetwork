import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-deploy-key-suffix", () => {
  test("harness-isolated-env-deploy-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", GATEHOUSE_DEPLOY_KEY: "x", TURNSTILE_DEPLOY_KEY: "x", KEYCARD_DEPLOY_KEY: "x", DOORWAY_DEPLOY_KEY: "x", ENTRYWAY_DEPLOY_KEY: "x" }); expect(env.GATEHOUSE_DEPLOY_KEY).toBeUndefined(); expect(env.TURNSTILE_DEPLOY_KEY).toBeUndefined(); expect(env.KEYCARD_DEPLOY_KEY).toBeUndefined(); expect(env.DOORWAY_DEPLOY_KEY).toBeUndefined(); expect(env.ENTRYWAY_DEPLOY_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DEPLOY_KEY: "x" }).NEW_VENDOR_DEPLOY_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DEPLOY_KEYARY: "x" }).NEW_VENDOR_DEPLOY_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DEPLOY_KEY: "x" }).DEPLOY_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_deploy_key: "x" }).vendor_deploy_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDEPLOY_KEY: "x" }).MYDEPLOY_KEY).toBe("x");
  });
});
