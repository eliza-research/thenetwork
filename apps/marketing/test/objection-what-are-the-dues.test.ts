import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-are-the-dues", () => {
  test("objection-what-are-the-dues", () => {
    expect(matchSocialObjection("What are the dues")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
