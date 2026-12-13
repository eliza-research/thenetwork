import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-send-me-the-invite", () => {
  test("ready-send-me-the-invite", () => {
    expect(matchSocialObjection("Send me the invite")).toBe("ready_to_join");
    expect(matchSocialObjection("Send me the link")).toBe("ready_to_join");
  });
});
