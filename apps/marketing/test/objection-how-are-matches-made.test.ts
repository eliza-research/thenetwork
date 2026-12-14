import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-are-matches-made", () => {
  test("objection-how-are-matches-made", () => {
    expect(matchSocialObjection("How are matches made")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
