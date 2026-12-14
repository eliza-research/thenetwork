import { describe, expect, test } from "vitest";
import { backupKey, backupKeyFromEnv } from "../backup/lib.ts";

const KEY = "k".repeat(40);

describe("backupKey padded secret", () => {
  test("leading or trailing whitespace is refused", () => {
    expect(() => backupKey(`${KEY}\n`)).toThrow(/whitespace/);
    expect(() => backupKey(` ${KEY}`)).toThrow(/whitespace/);
    expect(() => backupKey(" ".repeat(40))).toThrow(/whitespace/);
    expect(() => backupKeyFromEnv({ PLATFORM_ENV: "production", BACKUP_ENCRYPTION_KEY: `${KEY} ` }))
      .toThrow(/whitespace/);
  });

  test("an unpadded key and the short-key refusal are unchanged", () => {
    expect(backupKey(KEY).id).toBe(backupKey(KEY).id);
    expect(backupKeyFromEnv({ PLATFORM_ENV: "production", BACKUP_ENCRYPTION_KEY: KEY })!.id)
      .toBe(backupKey(KEY).id);
    expect(() => backupKey("short")).toThrow(/at least 32 bytes/);
  });
});
