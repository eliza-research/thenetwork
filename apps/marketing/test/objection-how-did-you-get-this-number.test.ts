import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-did-you-get-this-number", () => {
  test("objection-how-did-you-get-this-number", () => {
    expect(matchSocialObjection("How did you get this number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
