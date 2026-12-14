import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-reserve-me-a-seat", () => {
  test("ready-reserve-me-a-seat", () => {
    expect(matchSocialObjection("Reserve me a seat")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
