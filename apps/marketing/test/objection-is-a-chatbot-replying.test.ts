import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-a-chatbot-replying", () => {
  test("objection-is-a-chatbot-replying", () => {
    expect(matchSocialObjection("Is a chatbot replying")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
