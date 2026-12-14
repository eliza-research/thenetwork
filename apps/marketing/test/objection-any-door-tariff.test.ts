import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-door-tariff", () => {
  test("objection-any-door-tariff", () => {
    expect(matchSocialObjection("Any door tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
