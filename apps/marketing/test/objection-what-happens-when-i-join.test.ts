import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-happens-when-i-join", () => {
  test("objection-what-happens-when-i-join", () => {
    expect(matchSocialObjection("What happens when I join")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
