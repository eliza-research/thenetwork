import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-membership-charge", () => {
  test("objection-any-membership-charge", () => {
    expect(matchSocialObjection("Any membership charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
