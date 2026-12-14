import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-cold-messaging-me", () => {
  test("objection-are-you-cold-messaging-me", () => {
    expect(matchSocialObjection("Are you cold messaging me")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
