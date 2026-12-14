import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-where-did-you-hear-of-me", () => {
  test("objection-where-did-you-hear-of-me", () => {
    expect(matchSocialObjection("Where did you hear of me")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
