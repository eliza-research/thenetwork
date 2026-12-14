import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-anybody-real-here", () => {
  test("objection-is-anybody-real-here", () => {
    expect(matchSocialObjection("Is anybody real here")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
