import { describe, expect, test } from "vitest";
import { slotIndexOf } from "../src/apps/friendship/packMatcher.ts";
import { SLOTS } from "../src/apps/friendship/persona.ts";

describe("slotIndexOf minutes", () => {
  test("Saturday 12:59 New York is the afternoon slot, 11:59 is the morning slot", () => {
    // 2026-12-19 is a Saturday; America/New_York is UTC-5 then.
    expect(SLOTS[slotIndexOf(Date.UTC(2026, 11, 19, 17, 59))]).toBe("sat_pm");
    expect(SLOTS[slotIndexOf(Date.UTC(2026, 11, 19, 16, 59))]).toBe("sat_am");
    expect(SLOTS[slotIndexOf(Date.UTC(2026, 11, 19, 15, 0))]).toBe("sat_am");
  });
});
