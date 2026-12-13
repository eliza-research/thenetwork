import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection real person", () => {
  test("talking to a real person/human is an are-you-AI objection", () => {
    expect(matchSocialObjection("Am I talking to a real person?")).toBe("are_you_ai");
    expect(matchSocialObjection("Am I talking to a human?")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
