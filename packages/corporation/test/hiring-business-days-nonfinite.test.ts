import { describe, expect, it } from "vitest";
import { DAY } from "../../core/src/clock.ts";
import { countUtcBusinessDays } from "../src/hiring/engine.ts";

describe("countUtcBusinessDays non-finite inputs", () => {
  it("returns 0 instead of looping forever on an infinite end", () => {
    expect(countUtcBusinessDays(0, Infinity)).toBe(0);
    expect(countUtcBusinessDays(NaN, 10 * DAY)).toBe(0);
    expect(countUtcBusinessDays(0, NaN)).toBe(0);
  });
  it("still counts ordinary business days", () => {
    // 2026-11-02 is a Monday; +7 days spans Tue..Mon = 5 business days.
    const mon = Date.UTC(2026, 10, 2);
    expect(countUtcBusinessDays(mon, mon + 7 * DAY)).toBe(5);
    expect(countUtcBusinessDays(mon, mon)).toBe(0);
  });
});
