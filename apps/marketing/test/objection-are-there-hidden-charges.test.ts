import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-there-hidden-charges", () => {
  test("objection-are-there-hidden-charges", () => {
    expect(matchSocialObjection("Are there hidden charges")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
