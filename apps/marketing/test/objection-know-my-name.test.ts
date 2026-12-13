import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection know my name", () => {
  test("know-my-name and who-told-you questions are privacy objections", () => {
    expect(matchSocialObjection("how do you know my name?")).toBe("privacy_data");
    expect(matchSocialObjection("how do you know my email?")).toBe("privacy_data");
    expect(matchSocialObjection("who told you about me?")).toBe("privacy_data");
    expect(matchSocialObjection("how did you get my number?")).toBe("privacy_data");
  });
});
