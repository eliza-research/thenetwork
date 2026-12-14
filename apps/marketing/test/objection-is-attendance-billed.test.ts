import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-attendance-billed", () => {
  test("objection-is-attendance-billed", () => {
    expect(matchSocialObjection("Is attendance billed")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
