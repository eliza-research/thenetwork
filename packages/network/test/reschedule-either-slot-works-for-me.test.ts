import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-either-slot-works-for-me", () => {
  test("reschedule-either-slot-works-for-me", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Either slot works for me", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
    expect(parseNaturalReschedule("All good", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
  });
});
