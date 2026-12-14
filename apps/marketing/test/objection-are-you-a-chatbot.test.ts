import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-a-chatbot", () => {
  test("objection-are-you-a-chatbot", () => {
    expect(matchSocialObjection("Are you a chatbot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
