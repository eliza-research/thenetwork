import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-happy-with-either", () => {
  test("reschedule-happy-with-either", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Happy with either", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
    expect(parseNaturalReschedule("All good", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
  });
});
