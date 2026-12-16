import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-backup-key-suffix", () => {
  test("harness-isolated-env-backup-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SPARETIRE_BACKUP_KEY: "x", LIFEVEST_BACKUP_KEY: "x", SAFETYNET_BACKUP_KEY: "x", FALLBACKPLAN_BACKUP_KEY: "x", RESERVETANK_BACKUP_KEY: "x" }); expect(env.SPARETIRE_BACKUP_KEY).toBeUndefined(); expect(env.LIFEVEST_BACKUP_KEY).toBeUndefined(); expect(env.SAFETYNET_BACKUP_KEY).toBeUndefined(); expect(env.FALLBACKPLAN_BACKUP_KEY).toBeUndefined(); expect(env.RESERVETANK_BACKUP_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BACKUP_KEY: "x" }).NEW_VENDOR_BACKUP_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BACKUP_KEYARY: "x" }).NEW_VENDOR_BACKUP_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", BACKUP_KEY: "x" }).BACKUP_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_backup_key: "x" }).vendor_backup_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYBACKUP_KEY: "x" }).MYBACKUP_KEY).toBe("x");
  });
});
