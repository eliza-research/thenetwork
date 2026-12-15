import { describe, expect, test } from "vitest";
import { sameRescheduleRoster } from "../src/rescheduling.ts";

describe("net-reschedule-roster-order", () => {
  test("net-reschedule-roster-order", () => {
    expect(sameRescheduleRoster(["a", "b"] as never, ["b", "a", "a"] as never)).toBe(true);
    expect(sameRescheduleRoster(["a", "b"] as never, ["a", "c"] as never)).toBe(false);
  });
});
