import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-promoting-something", () => {
  test("objection-are-you-promoting-something", () => {
    expect(matchSocialObjection("Are you promoting something")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
