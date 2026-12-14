import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-did-you-trace-me", () => {
  test("objection-how-did-you-trace-me", () => {
    expect(matchSocialObjection("How did you trace me")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
