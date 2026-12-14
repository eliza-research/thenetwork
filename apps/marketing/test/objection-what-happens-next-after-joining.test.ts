import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-happens-next-after-joining", () => {
  test("objection-what-happens-next-after-joining", () => {
    expect(matchSocialObjection("What happens next after joining")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
