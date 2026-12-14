import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-an-advertisement", () => {
  test("objection-is-this-an-advertisement", () => {
    expect(matchSocialObjection("Is this an advertisement")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
