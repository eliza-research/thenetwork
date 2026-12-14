import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-a-marketing-message", () => {
  test("objection-is-this-a-marketing-message", () => {
    expect(matchSocialObjection("Is this a marketing message")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
