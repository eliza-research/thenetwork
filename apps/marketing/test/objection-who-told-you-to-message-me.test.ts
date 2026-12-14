import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-told-you-to-message-me", () => {
  test("objection-who-told-you-to-message-me", () => {
    expect(matchSocialObjection("Who told you to message me")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
