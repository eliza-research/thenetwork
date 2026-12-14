import { describe, expect, test } from "vitest";
import { LIVE_MEMBERSHIP, PHOTO_APPS, PHOTO_CONSENT, PHOTO_TYPES } from "../src/photos.ts";

describe("photo types/apps/consent/membership", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PHOTO_TYPES)).toBe(true);
    expect(Object.isFrozen(PHOTO_APPS)).toBe(true);
    expect(Object.isFrozen(PHOTO_CONSENT)).toBe(true);
    expect(Object.isFrozen(LIVE_MEMBERSHIP)).toBe(true);
  });
});
