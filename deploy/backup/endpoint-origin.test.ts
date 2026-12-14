import { describe, expect, test } from "vitest";
import { backupBucketFromEnv } from "./lib.ts";

const env = (extra: Record<string, string>) => ({
  BACKUP_R2_BUCKET: "backups",
  BACKUP_R2_ACCESS_KEY_ID: "key-id",
  BACKUP_R2_SECRET_ACCESS_KEY: "secret",
  ...extra,
});

describe("backupBucketFromEnv endpoint", () => {
  test("a plain http, credentialed or pathed endpoint is refused", () => {
    expect(() => backupBucketFromEnv(env({ BACKUP_R2_ENDPOINT: "http://acct.r2.cloudflarestorage.com" }))).toThrow(/endpoint/);
    expect(() => backupBucketFromEnv(env({ BACKUP_R2_ENDPOINT: "https://user:pass@acct.r2.cloudflarestorage.com" }))).toThrow(/endpoint/);
    expect(() => backupBucketFromEnv(env({ BACKUP_R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com/some/path" }))).toThrow(/endpoint/);
    expect(() => backupBucketFromEnv(env({ BACKUP_R2_ACCOUNT_ID: "acct@evil.example" }))).toThrow(/endpoint/);
  });

  test("an https origin and a plain account id still build the bucket", () => {
    expect(backupBucketFromEnv(env({ BACKUP_R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com" }))).toBeDefined();
    expect(backupBucketFromEnv(env({ BACKUP_R2_ACCOUNT_ID: "abc123" }))).toBeDefined();
  });
});
