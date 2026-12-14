import { expect, test } from "vitest";
import { parseNamedRescheduleRequest } from "../src/rescheduling.ts";

const TZ = "America/New_York";
const NOW = Date.UTC(2026, 9, 9, 14, 0);
const SATURDAY = Date.UTC(2026, 9, 10, 22, 0);
const NEXT_SATURDAY = Date.UTC(2026, 9, 17, 22, 0);
const BOOKINGS = [{ meetingAt: SATURDAY }, { meetingAt: NEXT_SATURDAY }];

test("a this/next weekday names the original and the target like the bare weekday", () => {
  expect(parseNamedRescheduleRequest("move this Saturday to Sunday at 7pm", {
    now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS,
  })).toEqual({ kind: "request", originalAt: SATURDAY, proposedAt: Date.UTC(2026, 9, 11, 23, 0) });
  expect(parseNamedRescheduleRequest("move next Saturday to next Sunday at 7pm", {
    now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS,
  })).toEqual({ kind: "request", originalAt: NEXT_SATURDAY, proposedAt: Date.UTC(2026, 9, 18, 23, 0) });
  expect(parseNamedRescheduleRequest("move Saturday to this Friday at 8pm", {
    now: NOW, receivedAt: NOW, tz: TZ, bookings: [{ meetingAt: SATURDAY }],
  })).toEqual({ kind: "request", originalAt: SATURDAY, proposedAt: Date.UTC(2026, 9, 10, 0, 0) });
});

test("this Saturday with no booking this Saturday stays a format reply", () => {
  expect(parseNamedRescheduleRequest("move this Saturday to Sunday at 7pm", {
    now: NOW, receivedAt: NOW, tz: TZ, bookings: [{ meetingAt: NEXT_SATURDAY }],
  })).toEqual({ kind: "format" });
});
