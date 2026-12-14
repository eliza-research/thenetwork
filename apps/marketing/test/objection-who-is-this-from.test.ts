import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-is-this-from", () => {
  test("objection-who-is-this-from", () => {
    expect(matchSocialObjection("Who is this from")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
