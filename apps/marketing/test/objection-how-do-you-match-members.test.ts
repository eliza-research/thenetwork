import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-you-match-members", () => {
  test("objection-how-do-you-match-members", () => {
    expect(matchSocialObjection("How do you match members")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
