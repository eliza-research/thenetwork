import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-a-human-writing-this", () => {
  test("objection-is-a-human-writing-this", () => {
    expect(matchSocialObjection("Is a human writing this")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
