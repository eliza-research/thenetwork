import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-are-introductions-made", () => {
  test("objection-how-are-introductions-made", () => {
    expect(matchSocialObjection("How are introductions made")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
