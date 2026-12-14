import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-a-salesperson", () => {
  test("objection-are-you-a-salesperson", () => {
    expect(matchSocialObjection("Are you a salesperson")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
