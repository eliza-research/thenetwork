import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-owns-this", () => {
  test("objection-who-owns-this", () => {
    expect(matchSocialObjection("Who owns this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
