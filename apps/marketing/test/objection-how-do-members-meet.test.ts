import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-do-members-meet", () => {
  test("objection-how-do-members-meet", () => {
    expect(matchSocialObjection("How do members meet")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
