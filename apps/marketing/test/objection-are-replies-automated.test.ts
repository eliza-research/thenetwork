import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-replies-automated", () => {
  test("objection-are-replies-automated", () => {
    expect(matchSocialObjection("Are replies automated")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
