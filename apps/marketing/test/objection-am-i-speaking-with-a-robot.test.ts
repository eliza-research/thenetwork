import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-speaking-with-a-robot", () => {
  test("objection-am-i-speaking-with-a-robot", () => {
    expect(matchSocialObjection("Am I speaking with a robot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
