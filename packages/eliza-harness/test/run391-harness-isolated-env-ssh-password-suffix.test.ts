import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-ssh-password-suffix", () => {
  test("harness-isolated-env-ssh-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SHELLGATE_SSH_PASSWORD: "x", TERMINALDESK_SSH_PASSWORD: "x", CONSOLEARCH_SSH_PASSWORD: "x", PROMPTVAULT_SSH_PASSWORD: "x", LOGINLEDGER_SSH_PASSWORD: "x" }); expect(env.SHELLGATE_SSH_PASSWORD).toBeUndefined(); expect(env.TERMINALDESK_SSH_PASSWORD).toBeUndefined(); expect(env.CONSOLEARCH_SSH_PASSWORD).toBeUndefined(); expect(env.PROMPTVAULT_SSH_PASSWORD).toBeUndefined(); expect(env.LOGINLEDGER_SSH_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SSH_PASSWORD: "x" }).NEW_VENDOR_SSH_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SSH_PASSWORDARY: "x" }).NEW_VENDOR_SSH_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SSH_PASSWORD: "x" }).SSH_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_ssh_password: "x" }).vendor_ssh_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSSH_PASSWORD: "x" }).MYSSH_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SSH_PASSWORDS: "x" }).SSH_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SSH_PASSWORD_OLD: "x" }).SSH_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SSH_PASSWORD_PREV: "x" }).SSH_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SSH_VENDOR_PASSWORD: "x" }).SSH_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SSH_PASSWORD_FILE: "x" }).SSH_PASSWORD_FILE).toBe("x");
  });
});
