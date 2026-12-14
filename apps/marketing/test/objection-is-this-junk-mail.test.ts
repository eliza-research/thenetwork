import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-junk-mail", () => {
  test("objection-is-this-junk-mail", () => {
    expect(matchSocialObjection("Is this junk mail")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
