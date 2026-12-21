import { expect, test } from "vitest";
import { parseNamedRescheduleRequest, parseNaturalRescheduleRequest } from "../src/rescheduling.ts";

const TZ = "America/New_York";
// Monday Oct 5 2026, 10:00 EDT.
const NOW = Date.UTC(2026, 9, 5, 14, 0);
const THURSDAY_7PM = Date.UTC(2026, 9, 8, 23, 0); // Thu Oct 8, 19:00 EDT
const FRIDAY_7PM = Date.UTC(2026, 9, 9, 23, 0); // Fri Oct 9, 19:00 EDT

test("postpone Thursday to Friday at 7 is parsed like move", () => {
  const ctx = {
    now: NOW,
    receivedAt: NOW,
    tz: TZ,
    bookings: [{ meetingAt: THURSDAY_7PM }],
  };
  const postponed = parseNamedRescheduleRequest("postpone Thursday to Friday at 7", ctx);
  const moved = parseNamedRescheduleRequest("move Thursday to Friday at 7", ctx);

  expect(postponed).toEqual({ kind: "request", originalAt: THURSDAY_7PM, proposedAt: FRIDAY_7PM });
  expect(postponed).toEqual(moved);
  expect(parseNaturalRescheduleRequest("postpone it to Friday at 7", ctx)).toEqual(moved);
});
