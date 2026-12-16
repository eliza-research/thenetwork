import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-webhook-token-suffix", () => {
  test("harness-isolated-env-webhook-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FISHINGLINE_WEBHOOK_TOKEN: "x", BAITBUCKET_WEBHOOK_TOKEN: "x", TACKLEBOX_WEBHOOK_TOKEN: "x", CASTINGNET_WEBHOOK_TOKEN: "x", DOCKLINE_WEBHOOK_TOKEN: "x" }); expect(env.FISHINGLINE_WEBHOOK_TOKEN).toBeUndefined(); expect(env.BAITBUCKET_WEBHOOK_TOKEN).toBeUndefined(); expect(env.TACKLEBOX_WEBHOOK_TOKEN).toBeUndefined(); expect(env.CASTINGNET_WEBHOOK_TOKEN).toBeUndefined(); expect(env.DOCKLINE_WEBHOOK_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WEBHOOK_TOKEN: "x" }).NEW_VENDOR_WEBHOOK_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WEBHOOK_TOKENARY: "x" }).NEW_VENDOR_WEBHOOK_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", WEBHOOK_TOKEN: "x" }).WEBHOOK_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_webhook_token: "x" }).vendor_webhook_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYWEBHOOK_TOKEN: "x" }).MYWEBHOOK_TOKEN).toBe("x");
  });
});
