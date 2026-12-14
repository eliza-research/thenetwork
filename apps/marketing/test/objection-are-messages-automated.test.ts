import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-messages-automated", () => {
  test("objection-are-messages-automated", () => {
    expect(matchSocialObjection("Are messages automated")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
