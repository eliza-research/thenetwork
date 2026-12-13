import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-charges", () => {
  test("objection-any-charges", () => {
    expect(matchSocialObjection("Are there any charges?")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free to join?")).toBe("is_it_free");
  });
});
