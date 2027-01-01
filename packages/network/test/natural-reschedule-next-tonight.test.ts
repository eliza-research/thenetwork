import { expect, test } from "vitest";
import { parseNamedRescheduleRequest } from "../src/rescheduling.ts";

const TZ = "America/New_York";
// Friday Oct 9 2026, 10:00 EDT. Two upcoming bookings, so the single-booking
// fallback cannot identify the original: the named-day path must do it.
const NOW = Date.UTC(2026, 9, 9, 14, 0);
const SATURDAY_6PM = Date.UTC(2026, 9, 10, 22, 0); // Sat Oct 10, 18:00 EDT
const SUNDAY_6PM = Date.UTC(2026, 9, 11, 22, 0); // Sun Oct 11, 18:00 EDT
const BOOKINGS = [{ meetingAt: SATURDAY_6PM }, { meetingAt: SUNDAY_6PM }];

test("named reschedule reads a 'next <weekday>' target like the single-booking path", () => {
  const nextFriday8pm = Date.UTC(2026, 9, 17, 0, 0); // Fri Oct 16, 20:00 EDT
  expect(
    parseNamedRescheduleRequest("move Saturday to next Friday at 8pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: SATURDAY_6PM, proposedAt: nextFriday8pm });
});

test("named reschedule reads a 'tonight' target later today", () => {
  const tonight8pm = Date.UTC(2026, 9, 10, 0, 0); // Fri Oct 9, 20:00 EDT
  expect(
    parseNamedRescheduleRequest("move Saturday to tonight at 8pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: SATURDAY_6PM, proposedAt: tonight8pm });
});

test("named reschedule still refuses a 'tonight' target already past", () => {
  expect(
    parseNamedRescheduleRequest("move Saturday to tonight at 9am", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "format" });
});
