import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-vault-key-suffix", () => {
  test("harness-isolated-env-vault-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", IRONSAFE_VAULT_KEY: "x", STEELDOOR_VAULT_KEY: "x", COMBINATIONLOCK_VAULT_KEY: "x", DEPOSITBOX_VAULT_KEY: "x", TREASURYROOM_VAULT_KEY: "x" }); expect(env.IRONSAFE_VAULT_KEY).toBeUndefined(); expect(env.STEELDOOR_VAULT_KEY).toBeUndefined(); expect(env.COMBINATIONLOCK_VAULT_KEY).toBeUndefined(); expect(env.DEPOSITBOX_VAULT_KEY).toBeUndefined(); expect(env.TREASURYROOM_VAULT_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VAULT_KEY: "x" }).NEW_VENDOR_VAULT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VAULT_KEYARY: "x" }).NEW_VENDOR_VAULT_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", VAULT_KEY: "x" }).VAULT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_vault_key: "x" }).vendor_vault_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYVAULT_KEY: "x" }).MYVAULT_KEY).toBe("x");
  });
});
