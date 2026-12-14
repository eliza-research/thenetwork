import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-joining-charge", () => {
  test("objection-any-joining-charge", () => {
    expect(matchSocialObjection("Any joining charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
