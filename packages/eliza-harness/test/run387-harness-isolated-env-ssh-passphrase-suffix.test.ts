import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-ssh-passphrase-suffix", () => {
  test("harness-isolated-env-ssh-passphrase-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TUNNELGATE_SSH_PASSPHRASE: "x", REMOTEPIER_SSH_PASSPHRASE: "x", SECUREBRIDGE_SSH_PASSPHRASE: "x", HIDDENSTAIR_SSH_PASSPHRASE: "x", PRIVATELANDING_SSH_PASSPHRASE: "x" }); expect(env.TUNNELGATE_SSH_PASSPHRASE).toBeUndefined(); expect(env.REMOTEPIER_SSH_PASSPHRASE).toBeUndefined(); expect(env.SECUREBRIDGE_SSH_PASSPHRASE).toBeUndefined(); expect(env.HIDDENSTAIR_SSH_PASSPHRASE).toBeUndefined(); expect(env.PRIVATELANDING_SSH_PASSPHRASE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SSH_PASSPHRASE: "x" }).NEW_VENDOR_SSH_PASSPHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SSH_PASSPHRASEARY: "x" }).NEW_VENDOR_SSH_PASSPHRASEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SSH_PASSPHRASE: "x" }).SSH_PASSPHRASE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_ssh_passphrase: "x" }).vendor_ssh_passphrase).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSSH_PASSPHRASE: "x" }).MYSSH_PASSPHRASE).toBe("x");
  });
});
