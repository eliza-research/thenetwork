import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-shared-my-contact", () => {
  test("objection-who-shared-my-contact", () => {
    expect(matchSocialObjection("Who shared my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
