import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-speaking-to-a-human", () => {
  test("objection-am-i-speaking-to-a-human", () => {
    expect(matchSocialObjection("Am I speaking to a human")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
