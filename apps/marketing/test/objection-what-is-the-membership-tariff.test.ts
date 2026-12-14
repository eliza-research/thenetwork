import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-is-the-membership-tariff", () => {
  test("objection-what-is-the-membership-tariff", () => {
    expect(matchSocialObjection("What is the membership tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
