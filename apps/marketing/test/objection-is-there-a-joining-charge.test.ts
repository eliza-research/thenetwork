import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-there-a-joining-charge", () => {
  test("objection-is-there-a-joining-charge", () => {
    expect(matchSocialObjection("Is there a joining charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
