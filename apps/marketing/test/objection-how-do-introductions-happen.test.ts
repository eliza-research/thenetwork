import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-introductions-happen", () => {
  test("objection-how-do-introductions-happen", () => {
    expect(matchSocialObjection("How do introductions happen")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
