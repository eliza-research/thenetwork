import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-annual-charge", () => {
  test("objection-annual-charge", () => {
    expect(matchSocialObjection("Annual charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
