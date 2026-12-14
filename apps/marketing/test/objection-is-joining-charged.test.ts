import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-joining-charged", () => {
  test("objection-is-joining-charged", () => {
    expect(matchSocialObjection("Is joining charged")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
