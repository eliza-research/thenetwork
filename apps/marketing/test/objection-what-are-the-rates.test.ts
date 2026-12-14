import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-are-the-rates", () => {
  test("objection-what-are-the-rates", () => {
    expect(matchSocialObjection("What are the rates")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
