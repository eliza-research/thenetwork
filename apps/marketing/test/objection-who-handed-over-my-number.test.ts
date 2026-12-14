import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-handed-over-my-number", () => {
  test("objection-who-handed-over-my-number", () => {
    expect(matchSocialObjection("Who handed over my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
