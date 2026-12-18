import { describe, expect, it } from "vitest";
import { nextLocalHour } from "../src/time.ts";

// America/New_York falls back on 2026-11-01: 02:00 EDT becomes 01:00 EST,
// so 01:00-01:59 happens twice, first at UTC-4 and then at UTC-5.
describe("nextLocalHour", () => {
  it("returns the second fall-back hour when it is next", () => {
    // 05:30Z is 01:30 EDT, the first pass. The next 01:00 in New York is
    // the second pass, 01:00 EST = 06:00Z, not tomorrow's 01:00.
    expect(
      new Date(nextLocalHour(Date.parse("2026-11-01T05:30:00Z"), "nyc", 1)).toISOString(),
    ).toBe("2026-11-01T06:00:00.000Z");
  });

  it("still returns the first pass before it starts, and tomorrow after it ends", () => {
    // 04:30Z is 00:30 EDT: the first 01:00 is still ahead.
    expect(
      new Date(nextLocalHour(Date.parse("2026-11-01T04:30:00Z"), "nyc", 1)).toISOString(),
    ).toBe("2026-11-01T05:00:00.000Z");
    // 06:30Z is 01:30 EST, the second pass: the next 01:00 is tomorrow.
    expect(
      new Date(nextLocalHour(Date.parse("2026-11-01T06:30:00Z"), "nyc", 1)).toISOString(),
    ).toBe("2026-11-02T06:00:00.000Z");
  });

  it("leaves the exact hour and the hour after the repeat alone", () => {
    // Exactly at the first 01:00, that hour is the answer, as before.
    expect(
      new Date(nextLocalHour(Date.parse("2026-11-01T05:00:00Z"), "nyc", 1)).toISOString(),
    ).toBe("2026-11-01T05:00:00.000Z");
    // From the first 01:30, the next 02:00 is 02:00 EST = 07:00Z.
    expect(
      new Date(nextLocalHour(Date.parse("2026-11-01T05:30:00Z"), "nyc", 2)).toISOString(),
    ).toBe("2026-11-01T07:00:00.000Z");
    // An ordinary day has no repeat to find.
    expect(
      new Date(nextLocalHour(Date.parse("2026-11-02T05:30:00Z"), "nyc", 1)).toISOString(),
    ).toBe("2026-11-02T06:00:00.000Z");
  });
});
