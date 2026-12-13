import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("privacy objection phrasing", () => {
  test("where-did-you-get-this-number variants are privacy_data", () => {
    expect(matchSocialObjection("where did you get this number?")).toBe("privacy_data");
    expect(matchSocialObjection("how did you get that email?")).toBe("privacy_data");
    expect(matchSocialObjection("who gave you this number?")).toBe("privacy_data");
    expect(matchSocialObjection("how does it work?")).toBe("how_does_it_work");
  });
});
