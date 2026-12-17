import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-backup-code-suffix", () => {
  test("harness-isolated-env-backup-code-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SPAREKEY_BACKUP_CODE: "x", RESERVEBATTERY_BACKUP_CODE: "x", EXTRAFUSE_BACKUP_CODE: "x", SAFETYPIN_BACKUP_CODE: "x", EMERGENCYBLANKET_BACKUP_CODE: "x" }); expect(env.SPAREKEY_BACKUP_CODE).toBeUndefined(); expect(env.RESERVEBATTERY_BACKUP_CODE).toBeUndefined(); expect(env.EXTRAFUSE_BACKUP_CODE).toBeUndefined(); expect(env.SAFETYPIN_BACKUP_CODE).toBeUndefined(); expect(env.EMERGENCYBLANKET_BACKUP_CODE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BACKUP_CODE: "x" }).NEW_VENDOR_BACKUP_CODE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BACKUP_CODEARY: "x" }).NEW_VENDOR_BACKUP_CODEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_CODE: "x" }).BACKUP_CODE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_backup_code: "x" }).vendor_backup_code).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYBACKUP_CODE: "x" }).MYBACKUP_CODE).toBe("x");
  });
});
