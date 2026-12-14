import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-pitching-me", () => {
  test("objection-are-you-pitching-me", () => {
    expect(matchSocialObjection("Are you pitching me")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
