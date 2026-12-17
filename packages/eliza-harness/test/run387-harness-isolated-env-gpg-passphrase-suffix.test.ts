import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-gpg-passphrase-suffix", () => {
  test("harness-isolated-env-gpg-passphrase-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SEALEDSCROLL_GPG_PASSPHRASE: "x", CIPHERLEDGER_GPG_PASSPHRASE: "x", SIGNETBOX_GPG_PASSPHRASE: "x", WAXSEALROOM_GPG_PASSPHRASE: "x", CODEDLETTER_GPG_PASSPHRASE: "x" }); expect(env.SEALEDSCROLL_GPG_PASSPHRASE).toBeUndefined(); expect(env.CIPHERLEDGER_GPG_PASSPHRASE).toBeUndefined(); expect(env.SIGNETBOX_GPG_PASSPHRASE).toBeUndefined(); expect(env.WAXSEALROOM_GPG_PASSPHRASE).toBeUndefined(); expect(env.CODEDLETTER_GPG_PASSPHRASE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_GPG_PASSPHRASE: "x" }).NEW_VENDOR_GPG_PASSPHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_GPG_PASSPHRASEARY: "x" }).NEW_VENDOR_GPG_PASSPHRASEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", GPG_PASSPHRASE: "x" }).GPG_PASSPHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_gpg_passphrase: "x" }).vendor_gpg_passphrase).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYGPG_PASSPHRASE: "x" }).MYGPG_PASSPHRASE).toBe("x");
  });
});
