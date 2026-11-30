import { expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// Monday 2026-10-05 12:00 EDT (16:00 UTC)
const NOW_MS = Date.UTC(2026, 9, 5, 16, 0);
// Wednesday 2026-10-07 18:00 EDT (22:00 UTC)
const ORIGINAL_AT = Date.UTC(2026, 9, 7, 22, 0);
const TZ = "America/New_York";

test("reads the proposed day and time after 'to' when the original day/time is also mentioned", () => {
  // Friday 2026-10-09 19:00 EDT (23:00 UTC)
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
  // Wednesday 2026-10-07 20:00 EDT (Thursday 00:00 UTC)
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
  // Friday 2026-10-09 19:00 EDT (23:00 UTC)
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
  // Thursday 2026-10-08 18:00 EDT (22:00 UTC)
  const thursday6pm = Date.UTC(2026, 9, 8, 22, 0);
  expect(
    parseNaturalReschedule("Push our Wednesday meeting to Thursday to avoid rain", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: thursday6pm });

  // Friday 2026-10-09 18:00 EDT (22:00 UTC)
  const friday6pm = Date.UTC(2026, 9, 9, 22, 0);
  expect(
    parseNaturalReschedule("move it to Friday", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: friday6pm });
});
