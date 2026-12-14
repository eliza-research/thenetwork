import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-enrol-me-please", () => {
  test("ready-enrol-me-please", () => {
    expect(matchSocialObjection("Enrol me please")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
