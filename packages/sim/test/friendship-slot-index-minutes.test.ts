import { expect, it } from "vitest";
import { slotIndexOf } from "../src/apps/friendship/packMatcher.ts";

// Saturday 2026-12-26 in America/New_York (EST, UTC-5): sat_pm=14:00 (index 6), sat_eve=19:00 (index 7).
it("slotIndexOf uses minutes when picking the nearest slot", () => {
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 21, 59))).toBe(7); // 16:59 EST, nearer 19:00 than 14:00
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 21, 31))).toBe(7); // 16:31 EST, past the 16:30 midpoint
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 21, 29))).toBe(6); // 16:29 EST, still nearer 14:00
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 21, 30, 0))).toBe(6); // 16:30:00 EST, exact tie keeps the earlier slot
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 21, 30, 30))).toBe(7); // 16:30:30 EST, seconds make it nearer 19:00
  expect(slotIndexOf(Date.UTC(2026, 11, 26, 19, 0))).toBe(6); // 14:00 EST
  expect(slotIndexOf(Date.UTC(2026, 11, 27, 0, 0))).toBe(7); // 19:00 EST
});
