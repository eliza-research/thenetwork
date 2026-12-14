import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-explain-the-matching-to-me", () => {
  test("objection-explain-the-matching-to-me", () => {
    expect(matchSocialObjection("Explain the matching to me")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
