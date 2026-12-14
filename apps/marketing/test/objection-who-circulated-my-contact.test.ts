import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-circulated-my-contact", () => {
  test("objection-who-circulated-my-contact", () => {
    expect(matchSocialObjection("Who circulated my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
