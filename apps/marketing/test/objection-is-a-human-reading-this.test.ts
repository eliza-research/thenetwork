import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-a-human-reading-this", () => {
  test("objection-is-a-human-reading-this", () => {
    expect(matchSocialObjection("Is a human reading this")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
