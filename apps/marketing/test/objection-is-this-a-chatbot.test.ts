import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-a-chatbot", () => {
  test("objection-is-this-a-chatbot", () => {
    expect(matchSocialObjection("Is this a chatbot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
