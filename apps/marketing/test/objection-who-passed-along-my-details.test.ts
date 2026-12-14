import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-passed-along-my-details", () => {
  test("objection-who-passed-along-my-details", () => {
    expect(matchSocialObjection("Who passed along my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
