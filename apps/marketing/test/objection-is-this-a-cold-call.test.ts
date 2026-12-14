import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-a-cold-call", () => {
  test("objection-is-this-a-cold-call", () => {
    expect(matchSocialObjection("Is this a cold call")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
