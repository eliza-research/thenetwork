import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection get this email", () => {
  test("how/where did you get this email/address is a privacy objection", () => {
    expect(matchSocialObjection("How did you get this email?")).toBe("privacy_data");
    expect(matchSocialObjection("Where did you get that address?")).toBe("privacy_data");
    expect(matchSocialObjection("How did you get my info?")).toBe("privacy_data");
  });
});
