import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-handed-you-my-details", () => {
  test("objection-who-handed-you-my-details", () => {
    expect(matchSocialObjection("Who handed you my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
