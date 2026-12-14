import { describe, expect, test } from "vitest";
import { LIVE_MEMBERSHIP_STATES, PHOTO_TEXT } from "../service/photoIntake.ts";

describe("photo intake states/text", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LIVE_MEMBERSHIP_STATES)).toBe(true);
    expect(Object.isFrozen(PHOTO_TEXT)).toBe(true);
  });
});
