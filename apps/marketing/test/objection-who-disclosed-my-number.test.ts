import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-disclosed-my-number", () => {
  test("objection-who-disclosed-my-number", () => {
    expect(matchSocialObjection("Who disclosed my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
