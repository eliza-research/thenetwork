import { describe, expect, test } from "vitest";
import { PHOTO_CONSENT } from "../src/photos.ts";

describe("photo consent freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PHOTO_CONSENT)).toBe(true);
    expect(() => (PHOTO_CONSENT as { version: string }).version = "2099-01-01").toThrow();
    expect(PHOTO_CONSENT.version).toBe("2026-11-23");
  });
});
