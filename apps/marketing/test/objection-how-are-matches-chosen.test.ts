import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-are-matches-chosen", () => {
  test("objection-how-are-matches-chosen", () => {
    expect(matchSocialObjection("How are matches chosen")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
