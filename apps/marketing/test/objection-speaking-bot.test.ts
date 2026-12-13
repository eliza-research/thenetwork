import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection speaking bot", () => {
  test("speaking/chatting with a bot is an are-you-AI objection", () => {
    expect(matchSocialObjection("Am I speaking with a bot?")).toBe("are_you_ai");
    expect(matchSocialObjection("Am I chatting with a human?")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
