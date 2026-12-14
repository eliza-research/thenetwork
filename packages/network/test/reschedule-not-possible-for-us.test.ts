import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-not-possible-for-us", () => {
  test("reschedule-not-possible-for-us", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Not possible for us", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
    expect(parseNaturalReschedule("Keep the original", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
  });
});
