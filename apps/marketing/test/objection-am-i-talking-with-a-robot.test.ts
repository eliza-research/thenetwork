import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-talking-with-a-robot", () => {
  test("objection-am-i-talking-with-a-robot", () => {
    expect(matchSocialObjection("Am I talking with a robot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
