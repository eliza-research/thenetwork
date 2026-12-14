import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-handed-you-my-email", () => {
  test("objection-who-handed-you-my-email", () => {
    expect(matchSocialObjection("Who handed you my email")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
