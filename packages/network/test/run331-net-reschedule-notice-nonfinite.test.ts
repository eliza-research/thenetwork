import { describe, expect, test } from "vitest";
import { rescheduleNoticeCurrent, rescheduleUpdateKey } from "../src/rescheduling.ts";

describe("net-reschedule-notice-nonfinite", () => {
  test("net-reschedule-notice-nonfinite", () => {
    expect(rescheduleNoticeCurrent({ id: "o1", current: true, meetingAt: Number.NaN, scheduleRevision: 1 }, ["m1"] as never, "m1" as never, rescheduleUpdateKey("o1", 1, "m1" as never), 0, true)).toBe(false);
    expect(rescheduleNoticeCurrent({ id: "o1", current: true, meetingAt: 1000, scheduleRevision: 1 }, ["m1"] as never, "m1" as never, rescheduleUpdateKey("o1", 1, "m1" as never), 0, true)).toBe(true);
  });
});
