import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-webhook-key-suffix", () => {
  test("harness-isolated-env-webhook-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CONTRACT_WEBHOOK_KEY: "x", DEED_WEBHOOK_KEY: "x", MANIFEST_WEBHOOK_KEY: "x", WAYBILL_WEBHOOK_KEY: "x", INVOICE_WEBHOOK_KEY: "x" }); expect(env.CONTRACT_WEBHOOK_KEY).toBeUndefined(); expect(env.DEED_WEBHOOK_KEY).toBeUndefined(); expect(env.MANIFEST_WEBHOOK_KEY).toBeUndefined(); expect(env.WAYBILL_WEBHOOK_KEY).toBeUndefined(); expect(env.INVOICE_WEBHOOK_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WEBHOOK_KEY: "x" }).NEW_VENDOR_WEBHOOK_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WEBHOOK_KEYARY: "x" }).NEW_VENDOR_WEBHOOK_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", WEBHOOK_KEY: "x" }).WEBHOOK_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_webhook_key: "x" }).vendor_webhook_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYWEBHOOK_KEY: "x" }).MYWEBHOOK_KEY).toBe("x");
  });
});
