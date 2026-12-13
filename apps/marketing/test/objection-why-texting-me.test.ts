import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection why texting me", () => {
  test("why are you texting/messaging/emailing me is a privacy objection", () => {
    expect(matchSocialObjection("Why are you texting me?")).toBe("privacy_data");
    expect(matchSocialObjection("Why are you emailing me?")).toBe("privacy_data");
    expect(matchSocialObjection("How did you find me?")).toBe("privacy_data");
  });
});
