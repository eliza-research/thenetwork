import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-mass-messaging", () => {
  test("objection-is-this-mass-messaging", () => {
    expect(matchSocialObjection("Is this mass messaging")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
