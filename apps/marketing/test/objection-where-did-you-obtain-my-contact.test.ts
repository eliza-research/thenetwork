import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-where-did-you-obtain-my-contact", () => {
  test("objection-where-did-you-obtain-my-contact", () => {
    expect(matchSocialObjection("Where did you obtain my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
