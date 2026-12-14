import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-someone-real-reading-this", () => {
  test("objection-is-someone-real-reading-this", () => {
    expect(matchSocialObjection("Is someone real reading this")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
