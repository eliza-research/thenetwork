import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-weekly-charge", () => {
  test("objection-any-weekly-charge", () => {
    expect(matchSocialObjection("Any weekly charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
