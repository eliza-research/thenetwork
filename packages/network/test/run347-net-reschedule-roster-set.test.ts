import { describe, expect, test } from "vitest";
import { sameRescheduleRoster } from "../src/rescheduling.ts";

describe("net-reschedule-roster-set", () => {
  test("net-reschedule-roster-set", () => {
    expect(sameRescheduleRoster(["a", "b"] as never, ["b", "a"] as never)).toBe(true);
    expect(sameRescheduleRoster(["a", "a"] as never, ["a", "b"] as never)).toBe(false);
    expect(sameRescheduleRoster(["a", "b"] as never, ["a", "c"] as never)).toBe(false);
  });
});
