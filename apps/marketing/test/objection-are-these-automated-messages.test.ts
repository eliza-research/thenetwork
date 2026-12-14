import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-are-these-automated-messages", () => {
  test("objection-are-these-automated-messages", () => {
    expect(matchSocialObjection("Are these automated messages")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
