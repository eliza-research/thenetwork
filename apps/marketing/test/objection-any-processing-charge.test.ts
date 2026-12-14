import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-processing-charge", () => {
  test("objection-any-processing-charge", () => {
    expect(matchSocialObjection("Any processing charge")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
