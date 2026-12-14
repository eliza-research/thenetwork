import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-a-sales-pitch", () => {
  test("objection-is-this-a-sales-pitch", () => {
    expect(matchSocialObjection("Is this a sales pitch")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
