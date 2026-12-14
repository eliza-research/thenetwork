import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-joining-tariff", () => {
  test("objection-any-joining-tariff", () => {
    expect(matchSocialObjection("Any joining tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
