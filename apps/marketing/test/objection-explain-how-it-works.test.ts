import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-explain-how-it-works", () => {
  test("objection-explain-how-it-works", () => {
    expect(matchSocialObjection("Explain how it works")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
