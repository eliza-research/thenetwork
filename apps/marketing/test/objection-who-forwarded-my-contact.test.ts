import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-forwarded-my-contact", () => {
  test("objection-who-forwarded-my-contact", () => {
    expect(matchSocialObjection("Who forwarded my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
