import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-monthly-charge", () => {
  test("objection-monthly-charge", () => {
    expect(matchSocialObjection("Monthly charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
