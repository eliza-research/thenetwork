import { describe, expect, test } from "vitest";
import { parseNaturalRescheduleRequest } from "../src/rescheduling.ts";

describe("reschedule bump postpone", () => {
  test("bump/postpone it to Friday is a reschedule request", () => {
    const now = Date.UTC(2026, 11, 14, 17, 0);
    const bookings = [{ meetingAt: Date.UTC(2026, 11, 17, 23, 0) }];
    expect(parseNaturalRescheduleRequest("bump it to Friday at 7", { now, bookings })?.kind).toBe("request");
    expect(parseNaturalRescheduleRequest("postpone it to Friday at 7", { now, bookings })?.kind).toBe("request");
    expect(parseNaturalRescheduleRequest("move it to Friday at 7", { now, bookings })?.kind).toBe("request");
  });
});
