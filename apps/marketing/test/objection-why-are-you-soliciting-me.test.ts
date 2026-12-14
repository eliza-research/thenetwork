import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-why-are-you-soliciting-me", () => {
  test("objection-why-are-you-soliciting-me", () => {
    expect(matchSocialObjection("Why are you soliciting me")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
