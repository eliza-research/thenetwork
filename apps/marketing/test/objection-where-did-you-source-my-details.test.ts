import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-where-did-you-source-my-details", () => {
  test("objection-where-did-you-source-my-details", () => {
    expect(matchSocialObjection("Where did you source my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
