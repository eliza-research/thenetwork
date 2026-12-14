import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-any-annual-dues", () => {
  test("objection-any-annual-dues", () => {
    expect(matchSocialObjection("Any annual dues")).toBe("is_it_free");
    expect(matchSocialObjection("Is it free?")).toBe("is_it_free");
  });
});
