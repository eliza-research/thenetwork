import { expect, it } from "vitest";
import { slotIndexOf } from "../src/apps/friendship/packMatcher.ts";

// Saturday 2026-12-26 in America/New_York (EST, UTC-5): sat_pm=14:00 (index 6), sat_eve=19:00 (index 7).
it("slotIndexOf uses minutes when picking the nearest slot", () => {
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 21, 59))).toBe(7); // 16:59 EST, nearer 19:00 than 14:00
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 19, 0))).toBe(6); // 14:00 EST
  expect(slotIndexOf(Date.UTC(2026, 11, 27, 0, 0))).toBe(7); // 19:00 EST
});
