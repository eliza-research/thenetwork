import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection selling", () => {
  test("what/are you selling is a spam objection", () => {
    expect(matchSocialObjection("What are you selling?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Are you selling something?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
