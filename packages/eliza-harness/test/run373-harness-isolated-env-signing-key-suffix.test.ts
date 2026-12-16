import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-signing-key-suffix", () => {
  test("harness-isolated-env-signing-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CONTRACT_SIGNING_KEY: "x", DEED_SIGNING_KEY: "x", MANIFEST_SIGNING_KEY: "x", WAYBILL_SIGNING_KEY: "x", INVOICE_SIGNING_KEY: "x" }); expect(env.CONTRACT_SIGNING_KEY).toBeUndefined(); expect(env.DEED_SIGNING_KEY).toBeUndefined(); expect(env.MANIFEST_SIGNING_KEY).toBeUndefined(); expect(env.WAYBILL_SIGNING_KEY).toBeUndefined(); expect(env.INVOICE_SIGNING_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SIGNING_KEY: "x" }).NEW_VENDOR_SIGNING_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SIGNING_KEYARY: "x" }).NEW_VENDOR_SIGNING_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SIGNING_KEY: "x" }).SIGNING_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_signing_key: "x" }).vendor_signing_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYSIGNING_KEY: "x" }).MYSIGNING_KEY).toBe("x");
  });
});
