import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection who can see profile", () => {
  test("objection who can see profile", () => {
    expect(matchSocialObjection("Who can see my profile?")).toBe("privacy_data");
    expect(matchSocialObjection("What about privacy?")).toBe("privacy_data");
  });
});
