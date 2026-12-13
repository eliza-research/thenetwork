import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("how-does-it-work phrasing", () => {
  test("that/what-does-it-do variants are how_does_it_work", () => {
    expect(matchSocialObjection("how does that work?")).toBe("how_does_it_work");
    expect(matchSocialObjection("what does this do?")).toBe("how_does_it_work");
    expect(matchSocialObjection("what's this for?")).toBe("how_does_it_work");
    expect(matchSocialObjection("how do I join?")).not.toBe("how_does_it_work");
  });
});
