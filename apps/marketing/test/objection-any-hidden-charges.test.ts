import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-hidden-charges", () => {
  test("objection-any-hidden-charges", () => {
    expect(matchSocialObjection("Any hidden charges")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
