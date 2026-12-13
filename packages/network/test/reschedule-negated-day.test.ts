import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const NOW_MS = Date.UTC(2026, 9, 5, 16, 0);
const ORIGINAL_AT = Date.UTC(2026, 9, 7, 22, 0);
const TZ = "America/New_York";
const at = (text: string) => parseNaturalReschedule(text, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT });

describe("negated reschedule day", () => {
  test("does not read a refused move day as a reschedule request", () => {
    expect(at("don't move it to Friday")).toBeUndefined();
    expect(at("do not reschedule to Friday")).toBeUndefined();
    expect(at("I don't want to move it to Friday")).toBeUndefined();
    expect(at("please don't push it to Saturday")).toBeUndefined();
    expect(at("can we not move it to Friday?")).toBeUndefined();
  });

  test("keeps genuine move-day requests", () => {
    const friday = { kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * 24 * 60 * 60 * 1000 };
    expect(at("move it to Friday")).toEqual(friday);
    expect(at("can we move it to Friday?")).toEqual(friday);
    expect(at("why not move it to Friday?")).toEqual(friday);
    expect(at("can't we move it to Friday?")).toEqual(friday);
  });
});
