import { describe, expect, test } from "vitest";
import { PHOTO_SEND_NOTICE } from "../src/photo-relay.ts";

describe("photo send notice", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PHOTO_SEND_NOTICE)).toBe(true);
  });
});
