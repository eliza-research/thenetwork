import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-cover-charge", () => {
  test("objection-any-cover-charge", () => {
    expect(matchSocialObjection("Any cover charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
