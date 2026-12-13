import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection sales pitch", () => {
  test("sales pitch and too-good-to-be-true are spam objections", () => {
    expect(matchSocialObjection("Is this a sales pitch?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Sounds too good to be true")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
