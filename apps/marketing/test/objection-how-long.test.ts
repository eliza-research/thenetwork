import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection how long", () => {
  test("how long does this take is a how-it-works objection", () => {
    expect(matchSocialObjection("How long does this take?")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
