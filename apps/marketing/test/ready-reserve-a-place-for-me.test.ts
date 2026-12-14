import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-reserve-a-place-for-me", () => {
  test("ready-reserve-a-place-for-me", () => {
    expect(matchSocialObjection("Reserve a place for me")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
