import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-handed-over-my-contact", () => {
  test("objection-who-handed-over-my-contact", () => {
    expect(matchSocialObjection("Who handed over my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
