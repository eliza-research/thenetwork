import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-do-i-need-a-paid-plan", () => {
  test("objection-do-i-need-a-paid-plan", () => {
    expect(matchSocialObjection("Do I need a paid plan")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
