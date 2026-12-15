import { describe, expect, test } from "vitest";
import { photoStorageFromEnv } from "../src/photos.ts";

describe("plat-photo-storage-env-spelling", () => {
  test("plat-photo-storage-env-spelling", () => {
    expect(photoStorageFromEnv({ PHOTO_STORAGE: " Local ", PLATFORM_ENV: "dev", PHOTO_DIR: "  " })?.kind).toBe("local");
    expect(() => photoStorageFromEnv({ PHOTO_STORAGE: "R2", R2_ACCOUNT_ID: "acct", R2_BUCKET: "  ", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s" })).toThrow("PHOTO_STORAGE=r2 needs");
    expect(photoStorageFromEnv({ PHOTO_STORAGE: "off" })).toBeUndefined();
  });
});
