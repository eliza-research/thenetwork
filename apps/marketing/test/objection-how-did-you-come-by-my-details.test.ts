import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-did-you-come-by-my-details", () => {
  test("objection-how-did-you-come-by-my-details", () => {
    expect(matchSocialObjection("How did you come by my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
