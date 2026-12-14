import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-did-you-obtain-my-details", () => {
  test("objection-how-did-you-obtain-my-details", () => {
    expect(matchSocialObjection("How did you obtain my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
