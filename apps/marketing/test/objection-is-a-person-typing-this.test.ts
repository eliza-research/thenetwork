import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-a-person-typing-this", () => {
  test("objection-is-a-person-typing-this", () => {
    expect(matchSocialObjection("Is a person typing this")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
