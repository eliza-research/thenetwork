import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-backup-password-suffix", () => {
  test("harness-isolated-env-backup-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SPAREVAULT_BACKUP_PASSWORD: "x", RESERVECABINET_BACKUP_PASSWORD: "x", FALLBACKARCH_BACKUP_PASSWORD: "x", SAFETYLEDGER_BACKUP_PASSWORD: "x", DUPLICATECHEST_BACKUP_PASSWORD: "x" }); expect(env.SPAREVAULT_BACKUP_PASSWORD).toBeUndefined(); expect(env.RESERVECABINET_BACKUP_PASSWORD).toBeUndefined(); expect(env.FALLBACKARCH_BACKUP_PASSWORD).toBeUndefined(); expect(env.SAFETYLEDGER_BACKUP_PASSWORD).toBeUndefined(); expect(env.DUPLICATECHEST_BACKUP_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BACKUP_PASSWORD: "x" }).NEW_VENDOR_BACKUP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BACKUP_PASSWORDARY: "x" }).NEW_VENDOR_BACKUP_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_PASSWORD: "x" }).BACKUP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_backup_password: "x" }).vendor_backup_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYBACKUP_PASSWORD: "x" }).MYBACKUP_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_PASSWORDS: "x" }).BACKUP_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_PASSWORD_OLD: "x" }).BACKUP_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_PASSWORD_PREV: "x" }).BACKUP_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_VENDOR_PASSWORD: "x" }).BACKUP_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_PASSWORD_FILE: "x" }).BACKUP_PASSWORD_FILE).toBe("x");
  });
});
