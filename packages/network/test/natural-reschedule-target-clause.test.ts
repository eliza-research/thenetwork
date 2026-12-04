import { expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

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

test("reads an explicit HH:MM next to a daypart instead of the daypart default", () => {
  const monday630pm = Date.UTC(2026, 9, 6, 22, 30);
  expect(
    parseNaturalReschedule("Can we reschedule to tomorrow evening 18:30?", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: monday630pm });

  expect(
    parseNaturalReschedule("Move it to tomorrow morning 9:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 13, 30) });

  expect(
    parseNaturalReschedule("Reschedule to tonight 20:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 0, 0) });

  expect(
    parseNaturalReschedule("Can we move it to Friday afternoon 14:30?", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 9, 18, 30) });

  expect(
    parseNaturalReschedule("Move it to tomorrow evening 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: monday630pm });

  expect(
    parseNaturalReschedule("Move it to tomorrow morning 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 10, 30) });

  expect(
    parseNaturalReschedule("Move it to tomorrow morning 12:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 4, 30) });

  expect(
    parseNaturalReschedule("Move it to tomorrow afternoon 12:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 16, 30) });

  expect(
    parseNaturalReschedule("Move it to tomorrow afternoon 2:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 18, 30) });

  // Daypart-only requests still read the daypart default.
  expect(
    parseNaturalReschedule("Move it to tomorrow evening", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 23, 0) });

  expect(
    parseNaturalReschedule("Move it to tomorrow morning", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 14, 0) });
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
