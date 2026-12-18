import { expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// Same context as the ISO row in evals/network/venue-swap-and-reschedule.jsonl:
// "Move it to 2026-10-10 15:00" in America/Chicago wants local hour 15.
const NOW_MS = Date.UTC(2026, 9, 5, 16, 0);
const ORIGINAL_AT = Date.UTC(2026, 9, 7, 0, 0);
const TZ = "America/Chicago";
// 2026-10-10 15:00 in Chicago (CDT, UTC-5).
const SAT_3PM = Date.UTC(2026, 9, 10, 20, 0);

function proposed(text: string) {
  return parseNaturalReschedule(text, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT });
}

test("reads am/pm after an ISO date like the same clock time without the date", () => {
  expect(proposed("Move it to 2026-10-10 3:00 pm")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: SAT_3PM,
  });
  expect(proposed("Move it to 2026-10-10 3:00pm")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: SAT_3PM,
  });
  expect(proposed("Move it to 2026-10-10 at 3pm")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: SAT_3PM,
  });
  // 12:30 am is half past midnight local, not half past noon.
  expect(proposed("Move it to 2026-10-10 12:30 am")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: Date.UTC(2026, 9, 10, 5, 30),
  });
  expect(proposed("Move it to 2026-10-10 12:30 pm")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: Date.UTC(2026, 9, 10, 17, 30),
  });
});

test("reads a range or seconds tail before the meridiem after an ISO date", () => {
  for (const text of [
    "Move it to 2026-10-10 3-4pm",
    "Move it to 2026-10-10 3:00-4:00pm",
    "Move it to 2026-10-10 3 to 4 pm",
    "Move it to 2026-10-10 3:00:30 pm",
  ]) {
    expect(proposed(text), text).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: SAT_3PM,
    });
  }
});

test("keeps the 24-hour reading when an ISO date has no am/pm", () => {
  expect(proposed("Move it to 2026-10-10 15:00")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: SAT_3PM,
  });
  expect(proposed("Move it to 2026-10-10 3:00")).toEqual({
    kind: "request",
    originalAt: ORIGINAL_AT,
    proposedAt: Date.UTC(2026, 9, 10, 8, 0),
  });
});
