import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-what-happens-after-i-join", () => {
  test("objection-what-happens-after-i-join", () => {
    expect(matchSocialObjection("What happens after I join")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
