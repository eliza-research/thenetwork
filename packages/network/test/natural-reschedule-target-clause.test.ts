import { expect, test } from "vitest";
import { parseNamedRescheduleRequest, parseNaturalReschedule } from "../src/rescheduling.ts";

const NOW_MS = Date.UTC(2026, 9, 5, 16, 0);
const ORIGINAL_AT = Date.UTC(2026, 9, 7, 22, 0);
const TZ = "America/New_York";

test("reads the proposed day and time after 'to' when the original day/time is also mentioned", () => {
  const friday7pm = Date.UTC(2026, 9, 9, 23, 0);
  expect(
    parseNaturalReschedule("Can we reschedule Wednesday to Friday at 7pm?", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: friday7pm });

  expect(
    parseNaturalReschedule("Move our Wednesday 6pm meetup to Friday at 7pm", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: friday7pm });
});

test("keeps the original day when only moving from an original time to a new time", () => {
  const wednesday8pm = Date.UTC(2026, 9, 8, 0, 0);
  expect(
    parseNaturalReschedule("Change the time from 6pm to 8pm", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: wednesday8pm });

  expect(
    parseNaturalReschedule("Move our Wednesday meeting to 8pm", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: wednesday8pm });
});

test("reads the proposed ISO timestamp after 'to' when both original and target timestamps appear", () => {
  const friday7pm = Date.UTC(2026, 9, 9, 23, 0);
  expect(
    parseNaturalReschedule("Can we reschedule 2026-10-07 18:00 to 2026-10-09 19:00?", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: friday7pm });
});

test("preserves single-target natural reschedule phrasing and trailing purpose clauses", () => {
  const thursday6pm = Date.UTC(2026, 9, 8, 22, 0);
  expect(
    parseNaturalReschedule("Push our Wednesday meeting to Thursday to avoid rain", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: thursday6pm });

  const friday6pm = Date.UTC(2026, 9, 9, 22, 0);
  expect(
    parseNaturalReschedule("move it to Friday", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: friday6pm });
});

test("rescheduling to today's weekday at a future time stays today, not next week", () => {
  const fridayMorning = Date.UTC(2026, 9, 9, 14, 0); // Fri Oct 9, 10:00 EDT
  const saturday6pm = Date.UTC(2026, 9, 10, 22, 0); // Sat Oct 10, 18:00 EDT
  const friday8pm = Date.UTC(2026, 9, 10, 0, 0); // Fri Oct 9, 20:00 EDT
  expect(
    parseNaturalReschedule("move it to Friday at 8pm", {
      nowMs: fridayMorning,
      tz: TZ,
      originalAt: saturday6pm,
    }),
  ).toEqual({ kind: "request", originalAt: saturday6pm, proposedAt: friday8pm });
  expect(
    parseNaturalReschedule("can we move it to this Friday at 8pm", {
      nowMs: fridayMorning,
      tz: TZ,
      originalAt: saturday6pm,
    }),
  ).toEqual({ kind: "request", originalAt: saturday6pm, proposedAt: friday8pm });

  const nextFriday8pm = Date.UTC(2026, 9, 17, 0, 0);
  expect(
    parseNaturalReschedule("move it to next Friday at 8pm", {
      nowMs: fridayMorning,
      tz: TZ,
      originalAt: saturday6pm,
    }),
  ).toEqual({ kind: "request", originalAt: saturday6pm, proposedAt: nextFriday8pm });
  const nextFriday9am = Date.UTC(2026, 9, 16, 13, 0);
  expect(
    parseNaturalReschedule("move it to Friday at 9am", {
      nowMs: fridayMorning,
      tz: TZ,
      originalAt: saturday6pm,
    }),
  ).toEqual({ kind: "request", originalAt: saturday6pm, proposedAt: nextFriday9am });
});

test("bare same-weekday rolls to next week while explicit 'this <weekday>' or explicit future time stays today across both parsers", () => {
  const nextMonday6pm = Date.UTC(2026, 9, 12, 22, 0); // Mon Oct 12, 18:00 EDT
  const todayMonday6pm = Date.UTC(2026, 9, 5, 22, 0); // Mon Oct 5, 18:00 EDT
  const todayMonday7pm = Date.UTC(2026, 9, 5, 23, 0); // Mon Oct 5, 19:00 EDT
  const friday6pm = Date.UTC(2026, 9, 9, 22, 0); // Fri Oct 9, 18:00 EDT
  const bookings = [{ meetingAt: ORIGINAL_AT }, { meetingAt: friday6pm }];

  expect(
    parseNaturalReschedule("move it to Monday", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: nextMonday6pm });

  expect(
    parseNaturalReschedule("can we move it to this Monday", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: todayMonday6pm });

  expect(
    parseNamedRescheduleRequest("move Wednesday to Monday", {
      now: NOW_MS,
      receivedAt: NOW_MS,
      tz: TZ,
      bookings,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: nextMonday6pm });

  expect(
    parseNamedRescheduleRequest("move Wednesday to Monday at 7pm", {
      now: NOW_MS,
      receivedAt: NOW_MS,
      tz: TZ,
      bookings,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: todayMonday7pm });
});
