import { describe, expect, test } from "vitest";
import { slotIndexOf } from "../src/apps/friends/packMatcher.ts";

describe("sim-slot-index-minutes", () => {
  test("sim-slot-index-minutes", () => {
    // 18:59 local is nearer the 19:00 slot than the 18:00 slot on the same day
    expect(slotIndexOf(at1859)).toBe(slot19);
  });
});
