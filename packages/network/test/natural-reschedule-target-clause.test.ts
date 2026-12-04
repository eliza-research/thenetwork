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

test("excludes rejected, duration and end times and keeps a 12-hour HH:MM only inside its daypart range", () => {
  const tuesday7pm = Date.UTC(2026, 9, 6, 23, 0);
  const tuesday10am = Date.UTC(2026, 9, 6, 14, 0);
  // A time after "not" / "instead of" / "till" / "until" is not the target.
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, not 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening instead of 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, gym till 8:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening until 8:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // An HH:MM followed by "hours" is a duration, not a start time.
  expect(
    parseNaturalReschedule("Move it to tomorrow morning for 1:30 hours", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday10am });
  // "for 1:30" with no unit is a duration too, not a start time.
  expect(
    parseNaturalReschedule("Move it to tomorrow morning, for 1:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday10am });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, for 1:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // The rejected time is skipped; the offered alternative after "but" is read.
  expect(
    parseNaturalReschedule("Move it to tomorrow evening not 6:30 but 7:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 23, 30) });
  // "anything but", "doesn't work" and "can't do" also reject the time.
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, anything but 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, 6:30 doesn't work", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, can't do 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // "except", "other than", "any time but", "can't make" and "is bad for me"
  // also reject the time (hermes re-review).
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, except 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, other than 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, any time but 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, can't make 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, 6:30 is bad for me", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // A 12-hour reading outside the daypart falls back to the daypart default.
  expect(
    parseNaturalReschedule("Move it to tomorrow evening 1:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow afternoon 9:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 19, 0) });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening 12:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // Night reads 12-hour times as AM, but 00:30 on the target date is the
  // night before, not tomorrow night — so 12:30 / 1:00 / 2:00 fall back to
  // the night default instead of reading a time on the wrong day.
  expect(
    parseNaturalReschedule("Move it to tomorrow night 12:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow night 1:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  expect(
    parseNaturalReschedule("Move it to tomorrow night 2:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // 11:00 is outside the night range (21:00-04:59), so the default is kept.
  expect(
    parseNaturalReschedule("Move it to tomorrow night 11:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: tuesday7pm });
  // A leading zero is a 24-hour literal, not a 12-hour time.
  expect(
    parseNaturalReschedule("Move it to tomorrow evening 07:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 11, 30) });
  // Morning 12:00 is midnight (00:00), inside the morning range.
  expect(
    parseNaturalReschedule("Move it to tomorrow morning 12:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 4, 0) });
  expect(
    parseNaturalReschedule("Move it to tomorrow afternoon 12:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 16, 0) });
  // In-range 12-hour times and 24-hour literals are unchanged.
  expect(
    parseNaturalReschedule("Move it to tomorrow morning 11:45", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 15, 45) });
  expect(
    parseNaturalReschedule("Move it to tomorrow afternoon 13:00", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 17, 0) });
  expect(
    parseNaturalReschedule("Move it to tomorrow evening, say 6:30", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 22, 30) });
  expect(
    parseNaturalReschedule("Move it to tomorrow 6:30 in the evening", {
      nowMs: NOW_MS,
      tz: TZ,
      originalAt: ORIGINAL_AT,
    }),
  ).toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 9, 6, 22, 30) });
});
