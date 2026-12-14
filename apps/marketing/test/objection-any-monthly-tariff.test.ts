import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-monthly-tariff", () => {
  test("objection-any-monthly-tariff", () => {
    expect(matchSocialObjection("Any monthly tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
