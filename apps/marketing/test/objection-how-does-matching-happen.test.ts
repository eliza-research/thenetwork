import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-matching-happen", () => {
  test("objection-how-does-matching-happen", () => {
    expect(matchSocialObjection("How does matching happen")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
