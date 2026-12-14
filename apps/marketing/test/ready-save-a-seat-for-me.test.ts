import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-save-a-seat-for-me", () => {
  test("ready-save-a-seat-for-me", () => {
    expect(matchSocialObjection("Save a seat for me")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
