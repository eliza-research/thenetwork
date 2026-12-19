import { describe, expect, test } from "vitest";
import { parseNamedRescheduleRequest } from "../src/rescheduling.ts";

const TZ = "America/New_York";
// Sunday Dec 20 2026, 12:00 EST; the booked meeting is Thursday Dec 24, 19:00 EST.
const NOW = Date.parse("2026-12-20T12:00:00-05:00");
const THURSDAY_7PM = Date.parse("2026-12-24T19:00:00-05:00");
const FRIDAY_7PM = Date.parse("2026-12-25T19:00:00-05:00");
const context = { now: NOW, receivedAt: NOW, tz: TZ, bookings: [{ meetingAt: THURSDAY_7PM }] };

describe("postpone named-day reschedule", () => {
  test("reads a postpone named-day request like a move request", () => {
    for (const text of ["postpone Thursday to Friday at 7", "can we postpone Thursday to Friday at 7?"]) {
      expect(parseNamedRescheduleRequest(text, context)).toEqual({
        kind: "request",
        originalAt: THURSDAY_7PM,
        proposedAt: FRIDAY_7PM,
      });
    }
  });

  test("a refused or targetless postpone stays unread", () => {
    expect(parseNamedRescheduleRequest("do not postpone Thursday to Friday at 7", context)).toBeUndefined();
    expect(parseNamedRescheduleRequest("postpone Thursday", context)).toBeUndefined();
  });
});
