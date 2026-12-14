import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-neither-afternoon-works", () => {
  test("reschedule-neither-afternoon-works", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Neither afternoon works", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
    expect(parseNaturalReschedule("Keep the original", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
  });
});
