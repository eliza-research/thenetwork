import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-revealed-my-number", () => {
  test("objection-who-revealed-my-number", () => {
    expect(matchSocialObjection("Who revealed my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
