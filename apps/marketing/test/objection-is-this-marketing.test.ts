import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-marketing", () => {
  test("objection-is-this-marketing", () => {
    expect(matchSocialObjection("Is this marketing")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
