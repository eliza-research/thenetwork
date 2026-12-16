import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-master-secret-suffix", () => {
  test("harness-isolated-env-master-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", KEYRING_MASTER_SECRET: "x", VAULTDOOR_MASTER_SECRET: "x", STRONGROOM_MASTER_SECRET: "x", LOCKSMITH_MASTER_SECRET: "x", PADLOCK_MASTER_SECRET: "x" }); expect(env.KEYRING_MASTER_SECRET).toBeUndefined(); expect(env.VAULTDOOR_MASTER_SECRET).toBeUndefined(); expect(env.STRONGROOM_MASTER_SECRET).toBeUndefined(); expect(env.LOCKSMITH_MASTER_SECRET).toBeUndefined(); expect(env.PADLOCK_MASTER_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MASTER_SECRET: "x" }).NEW_VENDOR_MASTER_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MASTER_SECRETARY: "x" }).NEW_VENDOR_MASTER_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", MASTER_SECRET: "x" }).MASTER_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_master_secret: "x" }).vendor_master_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYMASTER_SECRET: "x" }).MYMASTER_SECRET).toBe("x");
  });
});
