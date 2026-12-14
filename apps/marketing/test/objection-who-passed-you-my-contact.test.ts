import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-passed-you-my-contact", () => {
  test("objection-who-passed-you-my-contact", () => {
    expect(matchSocialObjection("Who passed you my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
