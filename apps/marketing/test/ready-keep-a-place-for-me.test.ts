import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-keep-a-place-for-me", () => {
  test("ready-keep-a-place-for-me", () => {
    expect(matchSocialObjection("Keep a place for me")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
