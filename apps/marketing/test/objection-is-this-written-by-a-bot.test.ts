import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-written-by-a-bot", () => {
  test("objection-is-this-written-by-a-bot", () => {
    expect(matchSocialObjection("Is this written by a bot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
