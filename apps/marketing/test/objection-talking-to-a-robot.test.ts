import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection talking to a robot", () => {
  test("objection talking to a robot", () => {
    expect(matchSocialObjection("Am I talking to a robot?")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
