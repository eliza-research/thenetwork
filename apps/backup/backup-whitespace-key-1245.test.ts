import { describe, expect, test } from "vitest";
import { backupKey, backupKeyFromEnv } from "./lib.ts";

describe("backupKey", () => {
  test("a whitespace-only secret is refused, however long", () => {
    expect(() => backupKey(" ".repeat(32))).toThrow(/only whitespace/);
    expect(() => backupKey(" \t\n".repeat(16))).toThrow(/only whitespace/);
    expect(() => backupKeyFromEnv({ PLATFORM_ENV: "production", BACKUP_ENCRYPTION_KEY: " ".repeat(40) })).toThrow(/only whitespace/);
    expect(() => backupKeyFromEnv({ PLATFORM_ENV: "dev", BACKUP_ENCRYPTION_KEY: " ".repeat(40) })).toThrow(/only whitespace/);
  });

  test("an ordinary secret still derives a key", () => {
    expect(backupKey("k".repeat(32)).id).toHaveLength(16);
    expect(backupKeyFromEnv({ PLATFORM_ENV: "dev" })).toBeUndefined();
  });
});
