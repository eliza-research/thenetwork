import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-anyone-actually-there", () => {
  test("objection-is-anyone-actually-there", () => {
    expect(matchSocialObjection("Is anyone actually there")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
