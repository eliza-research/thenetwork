import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-is-replying-to-me", () => {
  test("objection-who-is-replying-to-me", () => {
    expect(matchSocialObjection("Who is replying to me")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
