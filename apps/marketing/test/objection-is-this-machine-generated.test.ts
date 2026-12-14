import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-this-machine-generated", () => {
  test("objection-is-this-machine-generated", () => {
    expect(matchSocialObjection("Is this machine generated")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
