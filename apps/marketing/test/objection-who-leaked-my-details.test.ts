import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-leaked-my-details", () => {
  test("objection-who-leaked-my-details", () => {
    expect(matchSocialObjection("Who leaked my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
