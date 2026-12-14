import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-membership-work", () => {
  test("objection-how-does-membership-work", () => {
    expect(matchSocialObjection("How does membership work")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
