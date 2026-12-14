import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-dues-monthly", () => {
  test("objection-are-dues-monthly", () => {
    expect(matchSocialObjection("Are dues monthly")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
