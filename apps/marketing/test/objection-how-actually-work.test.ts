import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection how actually work", () => {
  test("actually/exactly variants are how-it-works objections", () => {
    expect(matchSocialObjection("How does this actually work?")).toBe("how_does_it_work");
    expect(matchSocialObjection("What exactly is this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does it work?")).toBe("how_does_it_work");
  });
});
