import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-there-any-charges", () => {
  test("objection-are-there-any-charges", () => {
    expect(matchSocialObjection("Are there any charges")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
