import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-that-suits-me", () => {
  test("reschedule-that-suits-me", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("That suits me", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
    expect(parseNaturalReschedule("That works", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
  });
});
