import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-gave-away-my-details", () => {
  test("objection-who-gave-away-my-details", () => {
    expect(matchSocialObjection("Who gave away my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
