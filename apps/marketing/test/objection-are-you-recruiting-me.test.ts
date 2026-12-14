import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-recruiting-me", () => {
  test("objection-are-you-recruiting-me", () => {
    expect(matchSocialObjection("Are you recruiting me")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
