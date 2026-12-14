import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-leaked-my-number", () => {
  test("objection-who-leaked-my-number", () => {
    expect(matchSocialObjection("Who leaked my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
