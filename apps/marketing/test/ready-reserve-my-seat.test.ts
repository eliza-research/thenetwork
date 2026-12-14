import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-reserve-my-seat", () => {
  test("ready-reserve-my-seat", () => {
    expect(matchSocialObjection("Reserve my seat")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
