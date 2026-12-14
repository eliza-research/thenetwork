import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-is-the-matching-process", () => {
  test("objection-what-is-the-matching-process", () => {
    expect(matchSocialObjection("What is the matching process")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
