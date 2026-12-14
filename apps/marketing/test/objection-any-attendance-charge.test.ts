import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-attendance-charge", () => {
  test("objection-any-attendance-charge", () => {
    expect(matchSocialObjection("Any attendance charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
