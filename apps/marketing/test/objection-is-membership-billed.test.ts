import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-membership-billed", () => {
  test("objection-is-membership-billed", () => {
    expect(matchSocialObjection("Is membership billed")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
