import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-why-am-i-receiving-marketing", () => {
  test("objection-why-am-i-receiving-marketing", () => {
    expect(matchSocialObjection("Why am I receiving marketing")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
