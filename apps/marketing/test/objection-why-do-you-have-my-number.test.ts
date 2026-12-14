import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-why-do-you-have-my-number", () => {
  test("objection-why-do-you-have-my-number", () => {
    expect(matchSocialObjection("Why do you have my number")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
