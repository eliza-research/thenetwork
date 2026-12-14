import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-are-people-matched", () => {
  test("objection-how-are-people-matched", () => {
    expect(matchSocialObjection("How are people matched")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
