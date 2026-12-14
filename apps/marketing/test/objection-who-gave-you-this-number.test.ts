import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-gave-you-this-number", () => {
  test("objection-who-gave-you-this-number", () => {
    expect(matchSocialObjection("Who gave you this number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
