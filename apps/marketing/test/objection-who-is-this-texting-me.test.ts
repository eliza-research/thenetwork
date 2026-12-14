import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-is-this-texting-me", () => {
  test("objection-who-is-this-texting-me", () => {
    expect(matchSocialObjection("Who is this texting me")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
