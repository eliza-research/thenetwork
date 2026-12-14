import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-chatting-with-a-person", () => {
  test("objection-am-i-chatting-with-a-person", () => {
    expect(matchSocialObjection("Am I chatting with a person")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
