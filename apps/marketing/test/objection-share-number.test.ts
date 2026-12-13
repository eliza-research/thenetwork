import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection share number", () => {
  test("share-my-number and who-sees-my-profile are privacy objections", () => {
    expect(matchSocialObjection("Will you share my number?")).toBe("privacy_data");
    expect(matchSocialObjection("Who sees my profile?")).toBe("privacy_data");
    expect(matchSocialObjection("How did you find me?")).toBe("privacy_data");
  });
});
