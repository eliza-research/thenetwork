import { describe, expect, test } from "vitest";
import { fromLocal, localParts } from "../src/time.ts";
import { computeFollowupTimestamp } from "../src/venues.ts";

describe("work-intro follow-up across DST", () => {
  test("a Saturday-evening work intro before spring-forward follows up Sunday 10:00, not Monday", () => {
    const tz = "America/New_York";
    // 2026-03-07 23:30 EST; clocks spring forward that night, so +24h lands Monday 00:30 EDT.
    const end = fromLocal(2026, 3, 7, 23.5, tz);
    const sched = computeFollowupTimestamp(end, tz, true);
    expect(sched.nextDay).toBe(true);
    expect(localParts(sched.scheduledAt, tz)).toMatchObject({ year: 2026, month: 3, day: 8, hour: 10, minute: 0 });
  });

  test("an ordinary evening work intro still follows up next day 10:00", () => {
    const tz = "America/New_York";
    const end = fromLocal(2026, 10, 14, 15, tz);
    const sched = computeFollowupTimestamp(end, tz, true);
    expect(sched.nextDay).toBe(true);
    expect(localParts(sched.scheduledAt, tz)).toMatchObject({ year: 2026, month: 10, day: 15, hour: 10, minute: 0 });
  });
});
