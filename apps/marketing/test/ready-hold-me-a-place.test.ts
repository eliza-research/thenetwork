import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-hold-me-a-place", () => {
  test("ready-hold-me-a-place", () => {
    expect(matchSocialObjection("Hold me a place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
