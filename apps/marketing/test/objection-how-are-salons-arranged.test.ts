import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-are-salons-arranged", () => {
  test("objection-how-are-salons-arranged", () => {
    expect(matchSocialObjection("How are salons arranged")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
