import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-either-time-is-fine", () => {
  test("reschedule-either-time-is-fine", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Either time is fine", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
    expect(parseNaturalReschedule("All good", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
  });
});
