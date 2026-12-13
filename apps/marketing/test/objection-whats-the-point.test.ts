import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection what's the point", () => {
  test("point questions are how-it-works objections", () => {
    expect(matchSocialObjection("what's the point?")).toBe("how_does_it_work");
    expect(matchSocialObjection("what is the point of this?")).toBe("how_does_it_work");
    expect(matchSocialObjection("how does this work?")).toBe("how_does_it_work");
  });
});
