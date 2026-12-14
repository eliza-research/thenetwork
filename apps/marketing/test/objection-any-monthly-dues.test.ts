import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-monthly-dues", () => {
  test("objection-any-monthly-dues", () => {
    expect(matchSocialObjection("Any monthly dues")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
