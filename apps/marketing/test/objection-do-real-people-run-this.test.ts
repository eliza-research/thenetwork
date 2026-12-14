import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-do-real-people-run-this", () => {
  test("objection-do-real-people-run-this", () => {
    expect(matchSocialObjection("Do real people run this")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
