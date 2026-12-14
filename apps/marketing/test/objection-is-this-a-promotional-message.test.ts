import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-a-promotional-message", () => {
  test("objection-is-this-a-promotional-message", () => {
    expect(matchSocialObjection("Is this a promotional message")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
