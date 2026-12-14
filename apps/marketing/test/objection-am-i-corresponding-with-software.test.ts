import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-corresponding-with-software", () => {
  test("objection-am-i-corresponding-with-software", () => {
    expect(matchSocialObjection("Am I corresponding with software")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
