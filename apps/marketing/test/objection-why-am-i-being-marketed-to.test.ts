import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-why-am-i-being-marketed-to", () => {
  test("objection-why-am-i-being-marketed-to", () => {
    expect(matchSocialObjection("Why am I being marketed to")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
