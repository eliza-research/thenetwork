import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("matchSocialObjection catch", () => {
  test("catch and too-good-to-be-true read as skeptical", () => {
    expect(matchSocialObjection("what's the catch?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("sounds too good to be true")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("is this a scam?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("sounds great")).toBeNull();
  });
});
