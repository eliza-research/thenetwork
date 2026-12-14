import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-enroll-me-please", () => {
  test("ready-enroll-me-please", () => {
    expect(matchSocialObjection("Enroll me please")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
