import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-did-someone-give-you-my-number", () => {
  test("objection-did-someone-give-you-my-number", () => {
    expect(matchSocialObjection("Did someone give you my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
