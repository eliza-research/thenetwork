import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("reschedule-either-date-suits-me", () => {
  test("reschedule-either-date-suits-me", () => {
    const nowMs = Date.UTC(2026, 11, 14, 17, 0);
    expect(parseNaturalReschedule("Either date suits me", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
    expect(parseNaturalReschedule("All good", { nowMs, openRef: "abc" })).toEqual({ kind: "vote", ref: "abc", accepted: true });
  });
});
