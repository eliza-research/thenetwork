import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-vault-token-suffix", () => {
  test("harness-isolated-env-vault-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", GRANITELEDGER_VAULT_TOKEN: "x", COPPERCISTERN_VAULT_TOKEN: "x", WALNUTDRAWER_VAULT_TOKEN: "x", PEWTERFLASK_VAULT_TOKEN: "x", OBSIDIANBOX_VAULT_TOKEN: "x" }); expect(env.GRANITELEDGER_VAULT_TOKEN).toBeUndefined(); expect(env.COPPERCISTERN_VAULT_TOKEN).toBeUndefined(); expect(env.WALNUTDRAWER_VAULT_TOKEN).toBeUndefined(); expect(env.PEWTERFLASK_VAULT_TOKEN).toBeUndefined(); expect(env.OBSIDIANBOX_VAULT_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VAULT_TOKEN: "x" }).NEW_VENDOR_VAULT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VAULT_TOKENARY: "x" }).NEW_VENDOR_VAULT_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", VAULT_TOKEN: "x" }).VAULT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_vault_token: "x" }).vendor_vault_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYVAULT_TOKEN: "x" }).MYVAULT_TOKEN).toBe("x");
  });
});
