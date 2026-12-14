import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-you-match-people", () => {
  test("objection-how-do-you-match-people", () => {
    expect(matchSocialObjection("How do you match people")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
