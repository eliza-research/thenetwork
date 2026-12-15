import { describe, expect, test } from "vitest";
import { rescheduleNoticeCurrent, rescheduleUpdateKey } from "../src/rescheduling.ts";

describe("net-reschedule-fractional-revision", () => {
  test("net-reschedule-fractional-revision", () => {
    const booking = (scheduleRevision: number) => ({ id: "b1", current: true, meetingAt: 100000, scheduleRevision });
    expect(rescheduleNoticeCurrent(booking(1.5), ["a" as never], "a" as never, rescheduleUpdateKey("b1", 1.5, "a" as never), 1000, true)).toBe(false);
    expect(rescheduleNoticeCurrent(booking(2), ["a" as never], "a" as never, rescheduleUpdateKey("b1", 2, "a" as never), 1000, true)).toBe(true);
  });
});
