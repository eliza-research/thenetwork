import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-sold-you-my-number", () => {
  test("objection-who-sold-you-my-number", () => {
    expect(matchSocialObjection("Who sold you my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
