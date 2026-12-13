import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("matchSocialObjection who is this", () => {
  test("identity and number-sharing questions read as privacy", () => {
    expect(matchSocialObjection("who is this?")).toBe("privacy_data");
    expect(matchSocialObjection("why are you messaging me?")).toBe("privacy_data");
    expect(matchSocialObjection("will you share my number?")).toBe("privacy_data");
    expect(matchSocialObjection("sounds great, tell me more")).not.toBe("privacy_data");
  });
});
