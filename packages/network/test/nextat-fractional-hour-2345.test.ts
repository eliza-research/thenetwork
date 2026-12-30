import { describe, expect, it } from "vitest";
import { nextAt } from "../src/outreach.ts";

// 2026-12-20 15:00 UTC is 10:00 in America/New_York (EST).
const t = Date.UTC(2026, 11, 20, 15, 0);

describe("nextAt", () => {
  it("lands on a fractional hour that is not a quarter hour", () => {
    // 12.1 local is 12:06 EST = 17:06 UTC the same day.
    expect(nextAt(t, 12.1)).toBe(Date.UTC(2026, 11, 20, 17, 6));
  });

  it("wraps an hour outside [0, 24) to the wall-clock hour it names", () => {
    // 25 local is 01:00 EST the next day = 06:00 UTC.
    expect(nextAt(t, 25)).toBe(Date.UTC(2026, 11, 21, 6, 0));
  });

  it("keeps whole-hour targets unchanged", () => {
    expect(nextAt(t, 12)).toBe(Date.UTC(2026, 11, 20, 17, 0));
    expect(nextAt(t, 9)).toBe(Date.UTC(2026, 11, 21, 14, 0));
  });
});
