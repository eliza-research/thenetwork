import { describe, expect, test } from "vitest";
import { PHOTO_APPS, PHOTO_TYPES } from "../src/photos.ts";

describe("photo types/apps freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PHOTO_TYPES)).toBe(true);
    expect(Object.isFrozen(PHOTO_APPS)).toBe(true);
    expect(() => (PHOTO_APPS as string[]).push("friends")).toThrow();
    expect(PHOTO_TYPES).toEqual(["image/jpeg", "image/png", "image/webp"]);
    expect(PHOTO_APPS).toEqual(["slop"]);
  });
});
