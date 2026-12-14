import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-charges-involved", () => {
  test("objection-any-charges-involved", () => {
    expect(matchSocialObjection("Any charges involved")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
