import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-there-an-annual-charge", () => {
  test("objection-is-there-an-annual-charge", () => {
    expect(matchSocialObjection("Is there an annual charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
