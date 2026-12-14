import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-chatting-with-a-robot", () => {
  test("objection-am-i-chatting-with-a-robot", () => {
    expect(matchSocialObjection("Am I chatting with a robot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
