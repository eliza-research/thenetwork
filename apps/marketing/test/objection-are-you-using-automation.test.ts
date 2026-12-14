import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-using-automation", () => {
  test("objection-are-you-using-automation", () => {
    expect(matchSocialObjection("Are you using automation")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
