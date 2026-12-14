import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-introductions-work", () => {
  test("objection-how-do-introductions-work", () => {
    expect(matchSocialObjection("How do introductions work")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
