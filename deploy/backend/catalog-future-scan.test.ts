import { describe, expect, test } from "vitest";
import { catalogMetrics } from "./ops.ts";

const NOW = 1_700_000_000_000;
const sqlReturning = (checkedAt: Date | null) => (async () => [{ checked_at: checkedAt }]) as never;

describe("catalogMetrics scan time", () => {
  test("a scan time in the future or unreadable reads as no scan", async () => {
    expect(await catalogMetrics(sqlReturning(new Date(NOW + 86_400_000)), NOW)).toEqual({ lastScanAgeMs: null });
    expect(await catalogMetrics(sqlReturning(new Date(Number.NaN)), NOW)).toEqual({ lastScanAgeMs: null });
  });

  test("a past scan keeps its age and no scan stays null", async () => {
    expect(await catalogMetrics(sqlReturning(new Date(NOW - 3_600_000)), NOW)).toEqual({ lastScanAgeMs: 3_600_000 });
    expect(await catalogMetrics(sqlReturning(null), NOW)).toEqual({ lastScanAgeMs: null });
  });
});
