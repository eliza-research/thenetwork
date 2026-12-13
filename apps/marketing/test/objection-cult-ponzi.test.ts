import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection cult/ponzi", () => {
  test("cult and ponzi questions are spam objections", () => {
    expect(matchSocialObjection("is this a cult?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("is this a ponzi scheme?")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("is this a scam?")).toBe("is_this_spam_or_scam");
  });
});
