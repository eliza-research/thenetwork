import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("ready-reserve-my-spot", () => {
  test("ready-reserve-my-spot", () => {
    expect(matchSocialObjection("Reserve my spot")).toBe("ready_to_join");
    expect(matchSocialObjection("Where do I join?")).toBe("ready_to_join");
  });
});
