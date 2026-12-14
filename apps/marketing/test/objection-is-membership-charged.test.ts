import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-membership-charged", () => {
  test("objection-is-membership-charged", () => {
    expect(matchSocialObjection("Is membership charged")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
