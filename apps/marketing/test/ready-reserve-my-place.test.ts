import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-reserve-my-place", () => {
  test("ready-reserve-my-place", () => {
    expect(matchSocialObjection("Reserve my place")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
