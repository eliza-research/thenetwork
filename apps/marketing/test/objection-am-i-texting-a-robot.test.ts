import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-texting-a-robot", () => {
  test("objection-am-i-texting-a-robot", () => {
    expect(matchSocialObjection("Am I texting a robot")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
