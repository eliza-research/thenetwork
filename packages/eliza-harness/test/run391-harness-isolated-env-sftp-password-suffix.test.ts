import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-sftp-password-suffix", () => {
  test("harness-isolated-env-sftp-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SECUREFERRY_SFTP_PASSWORD: "x", VAULTDOCKYARD_SFTP_PASSWORD: "x", LOCKEDWHARF_SFTP_PASSWORD: "x", SEALEDPIER_SFTP_PASSWORD: "x", GUARDEDCHANNEL_SFTP_PASSWORD: "x" }); expect(env.SECUREFERRY_SFTP_PASSWORD).toBeUndefined(); expect(env.VAULTDOCKYARD_SFTP_PASSWORD).toBeUndefined(); expect(env.LOCKEDWHARF_SFTP_PASSWORD).toBeUndefined(); expect(env.SEALEDPIER_SFTP_PASSWORD).toBeUndefined(); expect(env.GUARDEDCHANNEL_SFTP_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SFTP_PASSWORD: "x" }).NEW_VENDOR_SFTP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SFTP_PASSWORDARY: "x" }).NEW_VENDOR_SFTP_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SFTP_PASSWORD: "x" }).SFTP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_sftp_password: "x" }).vendor_sftp_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSFTP_PASSWORD: "x" }).MYSFTP_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SFTP_PASSWORDS: "x" }).SFTP_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SFTP_PASSWORD_OLD: "x" }).SFTP_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SFTP_PASSWORD_PREV: "x" }).SFTP_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SFTP_VENDOR_PASSWORD: "x" }).SFTP_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SFTP_PASSWORD_FILE: "x" }).SFTP_PASSWORD_FILE).toBe("x");
  });
});
