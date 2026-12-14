import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-you-pick-people", () => {
  test("objection-how-do-you-pick-people", () => {
    expect(matchSocialObjection("How do you pick people")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
