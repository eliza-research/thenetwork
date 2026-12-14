import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-costs-involved", () => {
  test("objection-any-costs-involved", () => {
    expect(matchSocialObjection("Any costs involved")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
