import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-trying-to-sell-me-something", () => {
  test("objection-are-you-trying-to-sell-me-something", () => {
    expect(matchSocialObjection("Are you trying to sell me something")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
