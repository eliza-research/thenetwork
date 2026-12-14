import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-unsolicited", () => {
  test("objection-is-this-unsolicited", () => {
    expect(matchSocialObjection("Is this unsolicited")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
