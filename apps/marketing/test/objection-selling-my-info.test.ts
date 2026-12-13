import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-selling-my-info", () => {
  test("objection-selling-my-info", () => {
    expect(matchSocialObjection("Stop selling my info")).toBe("privacy_data");
    expect(matchSocialObjection("Do not sell my info")).toBe("privacy_data");
  });
});
