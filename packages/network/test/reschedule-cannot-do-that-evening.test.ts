import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-cannot-do-that-evening", () => {
  test("reschedule-cannot-do-that-evening", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Cannot do that evening", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
    expect(parseNaturalReschedule("Keep the original", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: false });
  });
});
