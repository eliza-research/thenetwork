import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-is-the-tariff", () => {
  test("objection-what-is-the-tariff", () => {
    expect(matchSocialObjection("What is the tariff")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
