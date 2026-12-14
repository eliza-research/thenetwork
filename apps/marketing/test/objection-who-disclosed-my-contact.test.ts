import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-disclosed-my-contact", () => {
  test("objection-who-disclosed-my-contact", () => {
    expect(matchSocialObjection("Who disclosed my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
