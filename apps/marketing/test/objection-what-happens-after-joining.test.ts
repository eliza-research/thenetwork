import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-happens-after-joining", () => {
  test("objection-what-happens-after-joining", () => {
    expect(matchSocialObjection("What happens after joining")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
