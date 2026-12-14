import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-walk-me-through-joining", () => {
  test("objection-walk-me-through-joining", () => {
    expect(matchSocialObjection("Walk me through joining")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
