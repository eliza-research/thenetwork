import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-passed-on-my-number", () => {
  test("objection-who-passed-on-my-number", () => {
    expect(matchSocialObjection("Who passed on my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
