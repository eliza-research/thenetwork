import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-computer-generated", () => {
  test("objection-is-this-computer-generated", () => {
    expect(matchSocialObjection("Is this computer generated")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
