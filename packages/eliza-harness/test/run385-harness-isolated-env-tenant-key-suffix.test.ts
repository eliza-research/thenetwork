import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-tenant-key-suffix", () => {
  test("harness-isolated-env-tenant-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BRICKCOTTAGE_TENANT_KEY: "x", STONELANE_TENANT_KEY: "x", GARDENGATE_TENANT_KEY: "x", PORCHSWING_TENANT_KEY: "x", ROOFTOPDECK_TENANT_KEY: "x" }); expect(env.BRICKCOTTAGE_TENANT_KEY).toBeUndefined(); expect(env.STONELANE_TENANT_KEY).toBeUndefined(); expect(env.GARDENGATE_TENANT_KEY).toBeUndefined(); expect(env.PORCHSWING_TENANT_KEY).toBeUndefined(); expect(env.ROOFTOPDECK_TENANT_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TENANT_KEY: "x" }).NEW_VENDOR_TENANT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TENANT_KEYARY: "x" }).NEW_VENDOR_TENANT_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", TENANT_KEY: "x" }).TENANT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_tenant_key: "x" }).vendor_tenant_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYTENANT_KEY: "x" }).MYTENANT_KEY).toBe("x");
  });
});
