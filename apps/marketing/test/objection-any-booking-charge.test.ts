import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-booking-charge", () => {
  test("objection-any-booking-charge", () => {
    expect(matchSocialObjection("Any booking charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
