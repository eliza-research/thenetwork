import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-membership-dues", () => {
  test("objection-any-membership-dues", () => {
    expect(matchSocialObjection("Any membership dues")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
