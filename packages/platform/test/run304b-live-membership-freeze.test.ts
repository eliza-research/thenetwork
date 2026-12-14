import { describe, expect, test } from "vitest";
import { LIVE_MEMBERSHIP } from "../src/photos.ts";

describe("live membership freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LIVE_MEMBERSHIP)).toBe(true);
    expect(() => (LIVE_MEMBERSHIP as string[]).push("banned")).toThrow();
    expect(LIVE_MEMBERSHIP).toEqual(["active", "paused", "onboarding"]);
  });
});
