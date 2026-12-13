import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection talking to a bot", () => {
  test("talking-to and human-reading questions are AI objections", () => {
    expect(matchSocialObjection("am I talking to a bot?")).toBe("are_you_ai");
    expect(matchSocialObjection("am I talking to a human?")).toBe("are_you_ai");
    expect(matchSocialObjection("is a human reading this?")).toBe("are_you_ai");
    expect(matchSocialObjection("are you a bot?")).toBe("are_you_ai");
  });
});
