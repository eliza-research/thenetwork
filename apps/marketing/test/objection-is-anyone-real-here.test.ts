import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-anyone-real-here", () => {
  test("objection-is-anyone-real-here", () => {
    expect(matchSocialObjection("Is anyone real here")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
