import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-shared-out-my-details", () => {
  test("objection-who-shared-out-my-details", () => {
    expect(matchSocialObjection("Who shared out my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
