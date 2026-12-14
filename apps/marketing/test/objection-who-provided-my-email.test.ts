import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-provided-my-email", () => {
  test("objection-who-provided-my-email", () => {
    expect(matchSocialObjection("Who provided my email")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
