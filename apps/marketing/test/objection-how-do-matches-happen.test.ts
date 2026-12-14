import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-matches-happen", () => {
  test("objection-how-do-matches-happen", () => {
    expect(matchSocialObjection("How do matches happen")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
