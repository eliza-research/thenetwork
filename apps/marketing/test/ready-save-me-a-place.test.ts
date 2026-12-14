import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-save-me-a-place", () => {
  test("ready-save-me-a-place", () => {
    expect(matchSocialObjection("Save me a place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
