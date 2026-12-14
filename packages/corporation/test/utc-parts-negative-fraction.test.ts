import { describe, expect, test } from "vitest";
import { utcDatePartsFromMs } from "../src/age-authority.ts";

describe("utcDatePartsFromMs fractional milliseconds", () => {
  test("a fraction before the epoch belongs to the last millisecond of 1969", () => {
    const p = utcDatePartsFromMs(-0.5);
    expect([p.year, p.month, p.day, p.hour, p.minute, p.second, p.msPart]).toEqual([1969, 12, 31, 23, 59, 59, 999]);
    expect(utcDatePartsFromMs(-1.5).msPart).toBe(998);
  });

  test("whole and positive fractional milliseconds are unchanged", () => {
    const epoch = utcDatePartsFromMs(0);
    expect([epoch.year, epoch.month, epoch.day, epoch.msPart]).toEqual([1970, 1, 1, 0]);
    expect(utcDatePartsFromMs(1500.9).msPart).toBe(500);
    expect(utcDatePartsFromMs(-1000).second).toBe(59);
  });
});
