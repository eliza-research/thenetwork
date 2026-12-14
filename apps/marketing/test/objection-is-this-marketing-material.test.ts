import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-marketing-material", () => {
  test("objection-is-this-marketing-material", () => {
    expect(matchSocialObjection("Is this marketing material")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
