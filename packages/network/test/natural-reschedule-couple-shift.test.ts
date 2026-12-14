import { describe, expect, it } from "vitest";
import { HOUR, MINUTE } from "@thenetwork/core";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const NOW_MS = Date.UTC(2026, 9, 5, 16, 0);
const ORIGINAL_AT = Date.UTC(2026, 9, 7, 22, 0);
const TZ = "America/New_York";

describe("parseNaturalReschedule couple shifts", () => {
  it("reads a couple of hours as the two-hour shift two hours already reads", () => {
    const at = (text: string) => parseNaturalReschedule(text, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT });
    expect(at("move it a couple of hours later"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(at("push it back a couple hours"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(at("delay it by a couple of hours"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(at("move it a couple of hours earlier"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 2 * HOUR });
    expect(at("move it a couple of minutes earlier"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 2 * MINUTE });
    // Controls: the spelled-out form keeps its amount, and a couple with no
    // time unit is not a shift amount.
    expect(at("move it two hours later"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(at("don't move it a couple of hours later")).toBeUndefined();
  });
});
