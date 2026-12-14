import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-let-me-join", () => {
  test("ready-let-me-join", () => {
    expect(matchSocialObjection("Let me join")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
