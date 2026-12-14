import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-are-the-charges", () => {
  test("objection-what-are-the-charges", () => {
    expect(matchSocialObjection("What are the charges")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
