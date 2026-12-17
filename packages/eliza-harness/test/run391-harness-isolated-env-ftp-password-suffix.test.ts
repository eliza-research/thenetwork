import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-ftp-password-suffix", () => {
  test("harness-isolated-env-ftp-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FILEFERRY_FTP_PASSWORD: "x", DATADOCKYARD_FTP_PASSWORD: "x", UPLOADWHARF_FTP_PASSWORD: "x", TRANSFERPIER_FTP_PASSWORD: "x", CARGOCHANNEL_FTP_PASSWORD: "x" }); expect(env.FILEFERRY_FTP_PASSWORD).toBeUndefined(); expect(env.DATADOCKYARD_FTP_PASSWORD).toBeUndefined(); expect(env.UPLOADWHARF_FTP_PASSWORD).toBeUndefined(); expect(env.TRANSFERPIER_FTP_PASSWORD).toBeUndefined(); expect(env.CARGOCHANNEL_FTP_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_FTP_PASSWORD: "x" }).NEW_VENDOR_FTP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_FTP_PASSWORDARY: "x" }).NEW_VENDOR_FTP_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD: "x" }).FTP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_ftp_password: "x" }).vendor_ftp_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYFTP_PASSWORD: "x" }).MYFTP_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORDS: "x" }).FTP_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_OLD: "x" }).FTP_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_PREV: "x" }).FTP_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", FTP_VENDOR_PASSWORD: "x" }).FTP_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_FILE: "x" }).FTP_PASSWORD_FILE).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_NEW: "x" }).FTP_PASSWORD_NEW).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_CURRENT: "x" }).FTP_PASSWORD_CURRENT).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_PRIMARY: "x" }).FTP_PASSWORD_PRIMARY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", FTP_PASSWORD_ACTIVE: "x" }).FTP_PASSWORD_ACTIVE).toBeUndefined();
  });
});
