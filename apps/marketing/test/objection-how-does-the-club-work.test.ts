import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-the-club-work", () => {
  test("objection-how-does-the-club-work", () => {
    expect(matchSocialObjection("How does the club work")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
