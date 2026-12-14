import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-entrance-charge", () => {
  test("objection-any-entrance-charge", () => {
    expect(matchSocialObjection("Any entrance charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
