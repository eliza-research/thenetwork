import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-forwarded-you-my-number", () => {
  test("objection-who-forwarded-you-my-number", () => {
    expect(matchSocialObjection("Who forwarded you my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
