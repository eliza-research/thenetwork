import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-telemarketing", () => {
  test("objection-is-this-telemarketing", () => {
    expect(matchSocialObjection("Is this telemarketing")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
