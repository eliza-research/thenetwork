import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-admission-tariff", () => {
  test("objection-any-admission-tariff", () => {
    expect(matchSocialObjection("Any admission tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
