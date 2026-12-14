import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-put-me-down-for-it", () => {
  test("ready-put-me-down-for-it", () => {
    expect(matchSocialObjection("Put me down for it")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
