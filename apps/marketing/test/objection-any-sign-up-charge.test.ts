import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-sign-up-charge", () => {
  test("objection-any-sign-up-charge", () => {
    expect(matchSocialObjection("Any sign-up charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
