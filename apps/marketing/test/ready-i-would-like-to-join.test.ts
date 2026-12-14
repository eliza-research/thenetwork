import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-i-would-like-to-join", () => {
  test("ready-i-would-like-to-join", () => {
    expect(matchSocialObjection("I would like to join")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
