import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-where-did-you-come-across-my-contact", () => {
  test("objection-where-did-you-come-across-my-contact", () => {
    expect(matchSocialObjection("Where did you come across my contact")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
