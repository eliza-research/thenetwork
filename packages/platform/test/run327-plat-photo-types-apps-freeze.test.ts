import { describe, expect, test } from "vitest";
import { PHOTO_APPS, PHOTO_TYPES } from "../src/photos.ts";

describe("plat-photo-types-apps-freeze", () => {
  test("plat-photo-types-apps-freeze", () => {
    expect(() => (PHOTO_APPS as AppId[]).push("ntwrk" as never)).toThrow(); expect(PHOTO_APPS).toEqual(["slop"]);
    expect(PHOTO_TYPES).toContain("image/jpeg"); expect(Object.isFrozen(PHOTO_TYPES)).toBe(true);
  });
});
