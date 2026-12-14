import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-the-matching-work", () => {
  test("objection-how-does-the-matching-work", () => {
    expect(matchSocialObjection("How does the matching work")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
