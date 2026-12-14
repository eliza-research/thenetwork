import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-it-paid-or-free", () => {
  test("objection-is-it-paid-or-free", () => {
    expect(matchSocialObjection("Is it paid or free")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
