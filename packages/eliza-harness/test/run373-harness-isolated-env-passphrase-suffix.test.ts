import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-passphrase-suffix", () => {
  test("harness-isolated-env-passphrase-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", STRONGBOX_PASSPHRASE: "x", LOCKBOX_PASSPHRASE: "x", SAFEDEPOSIT_PASSPHRASE: "x", TREASURY_PASSPHRASE: "x", RESERVE_PASSPHRASE: "x" }); expect(env.STRONGBOX_PASSPHRASE).toBeUndefined(); expect(env.LOCKBOX_PASSPHRASE).toBeUndefined(); expect(env.SAFEDEPOSIT_PASSPHRASE).toBeUndefined(); expect(env.TREASURY_PASSPHRASE).toBeUndefined(); expect(env.RESERVE_PASSPHRASE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PASSPHRASE: "x" }).NEW_VENDOR_PASSPHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PASSPHRASEARY: "x" }).NEW_VENDOR_PASSPHRASEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PASSPHRASE: "x" }).PASSPHRASE).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_passphrase: "x" }).vendor_passphrase).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYPASSPHRASE: "x" }).MYPASSPHRASE).toBe("x");
  });
});
