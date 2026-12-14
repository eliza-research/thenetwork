import { describe, expect, test } from "vitest";
import { PHOTO_SEND_NOTICE } from "../src/photo-relay.ts";

describe("photo send notice freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PHOTO_SEND_NOTICE)).toBe(true);
    expect(() => (PHOTO_SEND_NOTICE as { version: string }).version = "2099-01-01").toThrow();
    expect(PHOTO_SEND_NOTICE.version).toBe("2026-11-22-d14");
  });
});
