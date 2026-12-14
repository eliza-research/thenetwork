import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-a-machine", () => {
  test("objection-are-you-a-machine", () => {
    expect(matchSocialObjection("Are you a machine")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
