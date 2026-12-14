import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-shared-my-number", () => {
  test("objection-who-shared-my-number", () => {
    expect(matchSocialObjection("Who shared my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
