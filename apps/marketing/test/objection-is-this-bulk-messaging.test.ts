import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-bulk-messaging", () => {
  test("objection-is-this-bulk-messaging", () => {
    expect(matchSocialObjection("Is this bulk messaging")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("Is this spam?")).toBe("is_this_spam_or_scam");
  });
});
