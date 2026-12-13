import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection too good to be true", () => {
  test("objection too good to be true", () => {
    expect(matchSocialObjection("This sounds too good to be true")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
