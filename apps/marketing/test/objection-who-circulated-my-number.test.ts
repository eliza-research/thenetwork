import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-circulated-my-number", () => {
  test("objection-who-circulated-my-number", () => {
    expect(matchSocialObjection("Who circulated my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
