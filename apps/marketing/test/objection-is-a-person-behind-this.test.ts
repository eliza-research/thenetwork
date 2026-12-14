import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-a-person-behind-this", () => {
  test("objection-is-a-person-behind-this", () => {
    expect(matchSocialObjection("Is a person behind this")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
