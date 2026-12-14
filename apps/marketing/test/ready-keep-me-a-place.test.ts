import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-keep-me-a-place", () => {
  test("ready-keep-me-a-place", () => {
    expect(matchSocialObjection("Keep me a place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
