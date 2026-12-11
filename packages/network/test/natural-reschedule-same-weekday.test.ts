import { expect, test } from "vitest";
import { parseNamedRescheduleRequest, parseNaturalRescheduleRequest } from "../src/rescheduling.ts";

const TZ = "America/New_York";
// Monday Oct 5 2026, 12:00 EDT. Two upcoming bookings, so the single-booking
// fallback cannot identify the original: the named-day path must do it.
const NOW = Date.UTC(2026, 9, 5, 16, 0);
const WEDNESDAY_6PM = Date.UTC(2026, 9, 7, 22, 0); // Wed Oct 7, 18:00 EDT
const FRIDAY_6PM = Date.UTC(2026, 9, 9, 22, 0); // Fri Oct 9, 18:00 EDT
const BOOKINGS = [{ meetingAt: WEDNESDAY_6PM }, { meetingAt: FRIDAY_6PM }];

test("naming today's weekday as the target reschedules to next week, not today", () => {
  const nextMonday6pm = Date.UTC(2026, 9, 12, 22, 0); // Mon Oct 12, 18:00 EDT
  expect(
    parseNamedRescheduleRequest("move Wednesday to Monday", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: nextMonday6pm });
});

test("naming today's weekday with a clock time also lands next week", () => {
  const nextMonday7pm = Date.UTC(2026, 9, 12, 23, 0); // Mon Oct 12, 19:00 EDT
  expect(
    parseNamedRescheduleRequest("move Wednesday to Monday at 7pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: nextMonday7pm });
});

test("a later weekday in the same week is unchanged", () => {
  expect(
    parseNamedRescheduleRequest("move Wednesday to Friday", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: FRIDAY_6PM });
});

test("tomorrow as the target still lands tomorrow, not next week", () => {
  const tomorrow8pm = Date.UTC(2026, 9, 7, 0, 0); // Tue Oct 6, 20:00 EDT
  expect(
    parseNamedRescheduleRequest("move Wednesday to tomorrow at 8pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: tomorrow8pm });
});

test("the original day still resolves to today when no booking identifies it", () => {
  const today7pm = Date.UTC(2026, 9, 5, 23, 0); // Mon Oct 5, 19:00 EDT
  const friday7pm = Date.UTC(2026, 9, 9, 23, 0); // Fri Oct 9, 19:00 EDT
  expect(
    parseNaturalRescheduleRequest("move Monday to Friday", { now: NOW, tz: TZ }),
  ).toEqual({ kind: "request", originalAt: today7pm, proposedAt: friday7pm });
});
