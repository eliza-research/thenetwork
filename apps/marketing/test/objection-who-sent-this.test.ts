import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-sent-this", () => {
  test("objection-who-sent-this", () => {
    expect(matchSocialObjection("Who sent this")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
