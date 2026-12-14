import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-am-i-messaging-a-machine", () => {
  test("objection-am-i-messaging-a-machine", () => {
    expect(matchSocialObjection("Am I messaging a machine")).toBe("are_you_ai");
    expect(matchSocialObjection("Are you a bot?")).toBe("are_you_ai");
  });
});
