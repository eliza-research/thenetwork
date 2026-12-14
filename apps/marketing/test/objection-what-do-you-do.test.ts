import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-do-you-do", () => {
  test("objection-what-do-you-do", () => {
    expect(matchSocialObjection("What do you do")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
