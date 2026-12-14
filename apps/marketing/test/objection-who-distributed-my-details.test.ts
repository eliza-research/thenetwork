import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-distributed-my-details", () => {
  test("objection-who-distributed-my-details", () => {
    expect(matchSocialObjection("Who distributed my details")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
