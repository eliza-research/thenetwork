import { describe, expect, test } from "vitest";
import { laneCategory } from "../src/match/profile.ts";

describe("profile-lane-prototype", () => {
  test("profile-lane-prototype", () => {
    expect(laneCategory("toString" as never)).toBeUndefined();
    expect(laneCategory("Friend")).toBe("social");
  });
});
