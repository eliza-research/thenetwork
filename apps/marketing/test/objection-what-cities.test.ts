import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection what cities", () => {
  test("what cities are you in is a how-it-works objection", () => {
    expect(matchSocialObjection("What cities are you in?")).toBe("how_does_it_work");
    expect(matchSocialObjection("Which cities are you in?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
