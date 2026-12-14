import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-is-my-number-safe", () => {
  test("objection-is-my-number-safe", () => {
    expect(matchSocialObjection("Is my number safe")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
