import { describe, expect, test } from "vitest";
import { PHOTO_APPS, PHOTO_TYPES } from "../src/photos.ts";

describe("plat-photo-types-frozen", () => {
  test("plat-photo-types-frozen", () => {
    expect(Object.isFrozen(PHOTO_TYPES)).toBe(true);
    expect(Object.isFrozen(PHOTO_APPS)).toBe(true);
    expect(PHOTO_TYPES).toContain("image/png");
    expect(PHOTO_TYPES).not.toContain("image/gif" as never);
    expect(PHOTO_APPS).toContain("slop" as never);
    expect(PHOTO_APPS).not.toContain("other" as never);
    expect(() => (PHOTO_TYPES as unknown as string[]).push("image/gif")).toThrow();
    expect(PHOTO_TYPES).not.toContain("image/gif" as never);
  });
});
