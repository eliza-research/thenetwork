import { describe, expect, test } from "vitest";
import { parseNaturalRescheduleRequest } from "../src/rescheduling.ts";
describe("parseNaturalRescheduleRequest noon", () => {
  test("noon reads as the proposed time", () => {
    const now = Date.UTC(2026, 11, 14, 15, 0);
    const thursdayEvening = Date.UTC(2026, 11, 18, 0, 0);
    const read = parseNaturalRescheduleRequest("move Thursday to Friday at noon", { now, bookings: [{ meetingAt: thursdayEvening }] });
    expect(read?.originalAt).toBe(thursdayEvening);
    expect(read?.proposedAt).toBe(Date.UTC(2026, 11, 18, 17, 0));
  });
});
