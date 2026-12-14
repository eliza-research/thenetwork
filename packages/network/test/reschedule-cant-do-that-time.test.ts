import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-cant-do-that-time", () => {
  test("reschedule-cant-do-that-time", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Can't do that time", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
    expect(parseNaturalReschedule("Can't make it", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
  });
});
