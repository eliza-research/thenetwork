import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-speaking-to-a-person", () => {
  test("objection-am-i-speaking-to-a-person", () => {
    expect(matchSocialObjection("Am I speaking to a person")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
