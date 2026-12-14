import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-passed-you-my-email", () => {
  test("objection-who-passed-you-my-email", () => {
    expect(matchSocialObjection("Who passed you my email")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
