import { expect, test } from "vitest";
import { parseNamedRescheduleRequest } from "../src/rescheduling.ts";

const TZ = "America/New_York";
// Monday Oct 5 2026, 12:00 EDT. Two upcoming bookings, so the named-day
// path must identify the original.
const NOW = Date.UTC(2026, 9, 5, 16, 0);
const WEDNESDAY_6PM = Date.UTC(2026, 9, 7, 22, 0); // Wed Oct 7, 18:00 EDT
const FRIDAY_6PM = Date.UTC(2026, 9, 9, 22, 0); // Fri Oct 9, 18:00 EDT
const BOOKINGS = [{ meetingAt: WEDNESDAY_6PM }, { meetingAt: FRIDAY_6PM }];

test("named reschedule reads 'this <weekday>' on both the original and proposed day", () => {
  const friday7pm = Date.UTC(2026, 9, 9, 23, 0); // Fri Oct 9, 19:00 EDT
  expect(
    parseNamedRescheduleRequest("move this Wednesday to this Friday at 7pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: friday7pm });

  expect(
    parseNamedRescheduleRequest("move Wednesday to this Friday at 7pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: friday7pm });
});

test("'this <weekday>' picks this week's booking when the same weekday repeats", () => {
  const nextWednesday6pm = Date.UTC(2026, 9, 14, 22, 0); // Wed Oct 14, 18:00 EDT
  const friday7pm = Date.UTC(2026, 9, 9, 23, 0);
  expect(
    parseNamedRescheduleRequest("move this Wednesday to this Friday at 7pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: [{ meetingAt: WEDNESDAY_6PM }, { meetingAt: nextWednesday6pm }],
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: friday7pm });
});

test("named reschedule reads a 'next <weekday>' original day", () => {
  // Friday Oct 9 2026, 10:00 EDT.
  const fridayNow = Date.UTC(2026, 9, 9, 14, 0);
  const saturday6pm = Date.UTC(2026, 9, 10, 22, 0); // Sat Oct 10, 18:00 EDT
  const wednesday6pm = Date.UTC(2026, 9, 14, 22, 0); // Wed Oct 14, 18:00 EDT
  const nextFriday7pm = Date.UTC(2026, 9, 16, 23, 0); // Fri Oct 16, 19:00 EDT
  expect(
    parseNamedRescheduleRequest("move next Wednesday to next Friday at 7pm", {
      now: fridayNow,
      receivedAt: fridayNow,
      tz: TZ,
      bookings: [{ meetingAt: saturday6pm }, { meetingAt: wednesday6pm }],
    }),
  ).toEqual({ kind: "request", originalAt: wednesday6pm, proposedAt: nextFriday7pm });
});

test("'this <today's weekday>' without a time stays today, bare weekday still rolls", () => {
  const todayMonday6pm = Date.UTC(2026, 9, 5, 22, 0); // Mon Oct 5, 18:00 EDT
  const nextMonday6pm = Date.UTC(2026, 9, 12, 22, 0); // Mon Oct 12, 18:00 EDT
  expect(
    parseNamedRescheduleRequest("move Wednesday to this Monday", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: todayMonday6pm });

  expect(
    parseNamedRescheduleRequest("move Wednesday to Monday", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: nextMonday6pm });
});

test("'this <weekday>' original refuses when only next week's booking exists", () => {
  const nextFriday6pm = Date.UTC(2026, 9, 16, 22, 0); // Fri Oct 16, 18:00 EDT
  expect(
    parseNamedRescheduleRequest("move this Friday to Saturday at 7pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: [{ meetingAt: WEDNESDAY_6PM }, { meetingAt: nextFriday6pm }],
    }),
  ).toEqual({ kind: "format" });
});

test("trailing 'please' still reaches the exact-date check", () => {
  const nextFriday6pm = Date.UTC(2026, 9, 16, 22, 0); // Fri Oct 16, 18:00 EDT
  expect(
    parseNamedRescheduleRequest("move this Friday to Sunday at 2pm please", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: [{ meetingAt: nextFriday6pm }],
    }),
  ).toEqual({ kind: "format" });

  const friday7pm = Date.UTC(2026, 9, 9, 23, 0); // Fri Oct 9, 19:00 EDT
  expect(
    parseNamedRescheduleRequest("move this Wednesday to this Friday at 7pm please", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: friday7pm });
});

test("zero-padded morning time stays morning for proposed and original", () => {
  const friday730am = Date.UTC(2026, 9, 9, 11, 30); // Fri Oct 9, 07:30 EDT
  expect(
    parseNamedRescheduleRequest("move this Wednesday to this Friday at 07:30", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: BOOKINGS,
    }),
  ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: friday730am });

  const wednesday730am = Date.UTC(2026, 9, 7, 11, 30); // Wed Oct 7, 07:30 EDT
  const wednesday730pm = Date.UTC(2026, 9, 7, 23, 30); // Wed Oct 7, 19:30 EDT
  const friday7pm = Date.UTC(2026, 9, 9, 23, 0);
  expect(
    parseNamedRescheduleRequest("move this Wednesday at 07:30 to this Friday at 7pm", {
      now: NOW,
      receivedAt: NOW,
      tz: TZ,
      bookings: [{ meetingAt: wednesday730am }, { meetingAt: wednesday730pm }],
    }),
  ).toEqual({ kind: "request", originalAt: wednesday730am, proposedAt: friday7pm });

  const friday730pm = Date.UTC(2026, 9, 9, 23, 30); // Fri Oct 9, 19:30 EDT
  for (const time of ["7:30", "07:30pm"]) {
    expect(
      parseNamedRescheduleRequest(`move this Wednesday to this Friday at ${time}`, {
        now: NOW,
        receivedAt: NOW,
        tz: TZ,
        bookings: BOOKINGS,
      }),
    ).toEqual({ kind: "request", originalAt: WEDNESDAY_6PM, proposedAt: friday730pm });
  }
});
