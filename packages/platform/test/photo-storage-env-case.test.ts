import { describe, expect, test } from "vitest";
import { photoStorageFromEnv } from "../src/photos.ts";

const r2Env = {
  R2_ACCOUNT_ID: "acct",
  R2_BUCKET: "photos",
  R2_ACCESS_KEY_ID: "key",
  R2_SECRET_ACCESS_KEY: "secret",
};

describe("photoStorageFromEnv spelling", () => {
  test("reads the known kinds regardless of case or padding", () => {
    expect(photoStorageFromEnv({ ...r2Env, PHOTO_STORAGE: "r2" })?.kind).toBe("r2");
    expect(photoStorageFromEnv({ ...r2Env, PHOTO_STORAGE: "R2" })?.kind).toBe("r2");
    expect(photoStorageFromEnv({ ...r2Env, PHOTO_STORAGE: " r2 " })?.kind).toBe("r2");
    expect(photoStorageFromEnv({ PHOTO_STORAGE: "LOCAL", PLATFORM_ENV: "dev" })?.kind).toBe("local");
  });

  test("an unknown kind is refused instead of silently turning photos off", () => {
    expect(() => photoStorageFromEnv({ ...r2Env, PHOTO_STORAGE: "s3" })).toThrow();
    expect(() => photoStorageFromEnv({ PHOTO_STORAGE: "disk", PLATFORM_ENV: "dev" })).toThrow();
  });

  test("unset or empty still means no photo storage", () => {
    expect(photoStorageFromEnv({})).toBeUndefined();
    expect(photoStorageFromEnv({ PHOTO_STORAGE: "" })).toBeUndefined();
    expect(photoStorageFromEnv({ PHOTO_STORAGE: "  " })).toBeUndefined();
  });
});
