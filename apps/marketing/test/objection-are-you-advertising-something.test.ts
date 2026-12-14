import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-advertising-something", () => {
  test("objection-are-you-advertising-something", () => {
    expect(matchSocialObjection("Are you advertising something")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
