import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-reserve-me-a-place", () => {
  test("ready-reserve-me-a-place", () => {
    expect(matchSocialObjection("Reserve me a place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
