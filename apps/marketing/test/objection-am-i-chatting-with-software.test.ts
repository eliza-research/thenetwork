import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-chatting-with-software", () => {
  test("objection-am-i-chatting-with-software", () => {
    expect(matchSocialObjection("Am I chatting with software")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
