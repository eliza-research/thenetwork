import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-renewal-charge", () => {
  test("objection-any-renewal-charge", () => {
    expect(matchSocialObjection("Any renewal charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
