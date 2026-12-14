import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-gave-out-my-number", () => {
  test("objection-who-gave-out-my-number", () => {
    expect(matchSocialObjection("Who gave out my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
