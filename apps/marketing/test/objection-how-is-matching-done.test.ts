import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-is-matching-done", () => {
  test("objection-how-is-matching-done", () => {
    expect(matchSocialObjection("How is matching done")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
