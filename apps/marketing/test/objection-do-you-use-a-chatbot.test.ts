import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-do-you-use-a-chatbot", () => {
  test("objection-do-you-use-a-chatbot", () => {
    expect(matchSocialObjection("Do you use a chatbot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
