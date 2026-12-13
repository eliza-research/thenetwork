import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection is this anonymous", () => {
  test("objection is this anonymous", () => {
    expect(matchSocialObjection("Is this anonymous?")).toBe("privacy_data");
    expect(matchSocialObjection("What about privacy?")).toBe("privacy_data");
  });
});
