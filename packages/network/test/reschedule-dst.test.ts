import { expect, test } from "vitest";
import { fromLocal, MINUTE } from "@thenetwork/core";
import { localBookingStart, parseNaturalReschedule } from "../src/rescheduling.ts";

const NY = "America/New_York";

test("parseNaturalReschedule advances calendar days across DST transitions instead of adding 24-hour intervals", () => {
  // 2026-11-01 is fall-back Sunday (25 hours long in America/New_York).
  // At 00:30 EDT, now + 24h is 23:30 EST on the same calendar day (2026-11-01), not tomorrow (2026-11-02).
  const fallBackMorning = fromLocal(2026, 11, 1, 0, NY) + 30 * MINUTE;
  const fallBackBooking = fromLocal(2026, 11, 1, 18, NY);
  const tomorrow = parseNaturalReschedule("can we move it to tomorrow at 7pm", {
    nowMs: fallBackMorning,
    tz: NY,
    originalAt: fallBackBooking,
  });
  expect(tomorrow?.kind).toBe("request");
  expect(localBookingStart(tomorrow?.kind === "request" ? tomorrow.proposedAt : 0, NY)).toBe("2026-11-02 19:00");

  const monday = parseNaturalReschedule("can we move it to monday at 7pm", {
    nowMs: fallBackMorning,
    tz: NY,
    originalAt: fallBackBooking,
  });
  expect(monday?.kind).toBe("request");
  expect(localBookingStart(monday?.kind === "request" ? monday.proposedAt : 0, NY)).toBe("2026-11-02 19:00");

  // 2026-03-08 is spring-forward Sunday (23 hours long in America/New_York).
  // At 2026-03-07 23:30 EST, now + 24h is 2026-03-09 00:30 EDT (skipping Sunday 2026-03-08).
  const beforeSpringForward = fromLocal(2026, 3, 7, 23, NY) + 30 * MINUTE;
  const springBooking = fromLocal(2026, 3, 8, 18, NY);
  const springTomorrow = parseNaturalReschedule("move it to tomorrow at 7pm", {
    nowMs: beforeSpringForward,
    tz: NY,
    originalAt: springBooking,
  });
  expect(springTomorrow?.kind).toBe("request");
  expect(localBookingStart(springTomorrow?.kind === "request" ? springTomorrow.proposedAt : 0, NY)).toBe("2026-03-08 19:00");

  const springSunday = parseNaturalReschedule("move it to sunday at 7pm", {
    nowMs: beforeSpringForward,
    tz: NY,
    originalAt: springBooking,
  });
  expect(springSunday?.kind).toBe("request");
  expect(localBookingStart(springSunday?.kind === "request" ? springSunday.proposedAt : 0, NY)).toBe("2026-03-08 19:00");
});

test("parseNaturalReschedule rejects nonexistent spring-forward and ambiguous fall-back local times", () => {
  const springNow = fromLocal(2026, 3, 7, 12, NY);
  const springBooking = fromLocal(2026, 3, 8, 18, NY);
  expect(parseNaturalReschedule("move it to 2:30am", {
    nowMs: springNow,
    tz: NY,
    originalAt: springBooking,
  })).toBeUndefined();
  expect(parseNaturalReschedule("move it to tomorrow at 2:30am", {
    nowMs: springNow,
    tz: NY,
    originalAt: springBooking,
  })).toBeUndefined();

  const fallNow = fromLocal(2026, 10, 31, 12, NY);
  const fallBooking = fromLocal(2026, 11, 1, 18, NY);
  expect(parseNaturalReschedule("move it to 1:30am", {
    nowMs: fallNow,
    tz: NY,
    originalAt: fallBooking,
  })).toBeUndefined();
  expect(parseNaturalReschedule("move it to tomorrow at 1:30am", {
    nowMs: fallNow,
    tz: NY,
    originalAt: fallBooking,
  })).toBeUndefined();
});
