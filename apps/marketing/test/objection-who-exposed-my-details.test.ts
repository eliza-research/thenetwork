import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-exposed-my-details", () => {
  test("objection-who-exposed-my-details", () => {
    expect(matchSocialObjection("Who exposed my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
