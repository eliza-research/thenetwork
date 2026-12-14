import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-walk-me-through-the-process", () => {
  test("objection-walk-me-through-the-process", () => {
    expect(matchSocialObjection("Walk me through the process")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
