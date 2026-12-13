import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("are-you-AI phrasing", () => {
  test("who-am-I-talking-to variants are are_you_ai", () => {
    expect(matchSocialObjection("who am I talking to?")).toBe("are_you_ai");
    expect(matchSocialObjection("am I talking to a bot?")).toBe("are_you_ai");
    expect(matchSocialObjection("is a human writing this?")).toBe("are_you_ai");
    expect(matchSocialObjection("how does it work?")).toBe("how_does_it_work");
  });
});
