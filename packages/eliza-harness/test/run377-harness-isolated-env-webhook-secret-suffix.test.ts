import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-webhook-secret-suffix", () => {
  test("harness-isolated-env-webhook-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", POSTHORN_WEBHOOK_SECRET: "x", MAILBAG_WEBHOOK_SECRET: "x", PARCELPOST_WEBHOOK_SECRET: "x", LETTERBOX_WEBHOOK_SECRET: "x", STAMPALBUM_WEBHOOK_SECRET: "x" }); expect(env.POSTHORN_WEBHOOK_SECRET).toBeUndefined(); expect(env.MAILBAG_WEBHOOK_SECRET).toBeUndefined(); expect(env.PARCELPOST_WEBHOOK_SECRET).toBeUndefined(); expect(env.LETTERBOX_WEBHOOK_SECRET).toBeUndefined(); expect(env.STAMPALBUM_WEBHOOK_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WEBHOOK_SECRET: "x" }).NEW_VENDOR_WEBHOOK_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WEBHOOK_SECRETARY: "x" }).NEW_VENDOR_WEBHOOK_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", WEBHOOK_SECRET: "x" }).WEBHOOK_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_webhook_secret: "x" }).vendor_webhook_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYWEBHOOK_SECRET: "x" }).MYWEBHOOK_SECRET).toBe("x");
  });
});
