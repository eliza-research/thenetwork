import { expect, test } from "vitest";
import { parseNaturalRescheduleRequest } from "../src/rescheduling.ts";

// Saturday 2026-12-12 12:00 in New York; the booking is that evening at 19:00.
const now = Date.UTC(2026, 11, 12, 17);
const tonight = Date.UTC(2026, 11, 13, 0);
const tomorrowEvening = Date.UTC(2026, 11, 14, 0);

test("the original day reads tonight like today and like the proposed day", () => {
  expect(parseNaturalRescheduleRequest("move today to tomorrow at 7", { now, bookings: [{ meetingAt: tonight }] }))
    .toEqual({ kind: "request", originalAt: tonight, proposedAt: tomorrowEvening });
  expect(parseNaturalRescheduleRequest("move tonight to tomorrow at 7", { now, bookings: [{ meetingAt: tonight }] }))
    .toEqual({ kind: "request", originalAt: tonight, proposedAt: tomorrowEvening });
  expect(parseNaturalRescheduleRequest("move it to tonight at 9", { now, bookings: [{ meetingAt: tonight }] }))
    .toEqual({ kind: "request", originalAt: tonight, proposedAt: Date.UTC(2026, 11, 13, 2) });
});
