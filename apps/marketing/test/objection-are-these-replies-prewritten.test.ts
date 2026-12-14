import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-these-replies-prewritten", () => {
  test("objection-are-these-replies-prewritten", () => {
    expect(matchSocialObjection("Are these replies prewritten")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
