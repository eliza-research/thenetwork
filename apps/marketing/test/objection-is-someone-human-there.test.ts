import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-someone-human-there", () => {
  test("objection-is-someone-human-there", () => {
    expect(matchSocialObjection("Is someone human there")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
