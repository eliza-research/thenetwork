import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-marketing-to-me", () => {
  test("objection-are-you-marketing-to-me", () => {
    expect(matchSocialObjection("Are you marketing to me")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
