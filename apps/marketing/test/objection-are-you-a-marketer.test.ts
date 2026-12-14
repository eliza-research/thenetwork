import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-a-marketer", () => {
  test("objection-are-you-a-marketer", () => {
    expect(matchSocialObjection("Are you a marketer")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
