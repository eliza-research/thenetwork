import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";

describe("eng-bias-monitor-counts-finite", () => {
  test("eng-bias-monitor-counts-finite", () => {
    const report = biasMonitor([{ group: "a", memberMonths: 10, proposals: Number.NaN, dates: -3, secondDates: 1 }]); expect(Number.isFinite(report.overall.proposals)).toBe(true); expect(report.groups.a!.rate.dates).toBeGreaterThanOrEqual(0);
    const ok = biasMonitor([{ group: "a", memberMonths: 10, proposals: 5, dates: 2, secondDates: 1 }]); expect(ok.overall.proposals).toBeCloseTo(0.5);
  });
});
