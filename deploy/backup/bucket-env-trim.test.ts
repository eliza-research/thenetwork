import { describe, expect, test } from "vitest";
import { backupBucketFromEnv } from "./lib.ts";

const base = {
  BACKUP_R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  BACKUP_R2_BUCKET: "backups",
  BACKUP_R2_ACCESS_KEY_ID: "key-id",
  BACKUP_R2_SECRET_ACCESS_KEY: "secret",
};

describe("backupBucketFromEnv", () => {
  test("padded env values read as the values they name", () => {
    const store = backupBucketFromEnv({
      BACKUP_R2_ENDPOINT: `  ${base.BACKUP_R2_ENDPOINT}  `,
      BACKUP_R2_BUCKET: "  backups  ",
      BACKUP_R2_ACCESS_KEY_ID: "  key-id  ",
      BACKUP_R2_SECRET_ACCESS_KEY: "  secret  ",
    });
    expect((store as unknown as { bucket: string }).bucket).toBe("backups");
    const byAccount = backupBucketFromEnv({ ...base, BACKUP_R2_ENDPOINT: undefined, BACKUP_R2_ACCOUNT_ID: "  acct  " });
    expect((byAccount as unknown as { bucket: string }).bucket).toBe("backups");
  });

  test("a padded backup bucket still cannot be the photo bucket", () => {
    expect(() => backupBucketFromEnv({ ...base, BACKUP_R2_BUCKET: "  photos  ", R2_BUCKET: "photos" }))
      .toThrow(/photo bucket/);
    expect(() => backupBucketFromEnv({ ...base, BACKUP_R2_BUCKET: "photos", R2_BUCKET: "  photos  " }))
      .toThrow(/photo bucket/);
    expect(() => backupBucketFromEnv({ ...base, BACKUP_R2_BUCKET: "   " })).toThrow(/BACKUP_R2_BUCKET/);
  });
});
