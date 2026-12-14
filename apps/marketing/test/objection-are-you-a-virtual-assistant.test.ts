import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-you-a-virtual-assistant", () => {
  test("objection-are-you-a-virtual-assistant", () => {
    expect(matchSocialObjection("Are you a virtual assistant")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
