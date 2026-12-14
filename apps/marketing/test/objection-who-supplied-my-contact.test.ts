import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-supplied-my-contact", () => {
  test("objection-who-supplied-my-contact", () => {
    expect(matchSocialObjection("Who supplied my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
