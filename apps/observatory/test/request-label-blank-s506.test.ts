import { describe, expect, test } from "vitest";
import { requestLabel } from "../src/events.ts";
describe("request label", () => {
  test("a blank first tag does not blank the label when a real tag follows", () => {
    expect(requestLabel({ tags: ["  ", "trail_running"], category: "social" })).toBe("someone into trail running");
  });
  test("a blank category falls back to social, padded values are trimmed", () => {
    expect(requestLabel({ tags: [], category: "  " })).toBe("a social request");
    expect(requestLabel({ tags: [" tennis "], category: "social" })).toBe("someone into tennis");
    expect(requestLabel({ tags: [], category: " hobby " })).toBe("a hobby request");
  });
});
