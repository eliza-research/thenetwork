import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-generated-text", () => {
  test("objection-is-this-generated-text", () => {
    expect(matchSocialObjection("Is this generated text")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
