import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/love/biasMonitor.ts";

describe("biasMonitor invalid rows", () => {
  test("one NaN-exposure row does not poison the overall rate or hide an alert", () => {
    const rows = [
      ...Array.from({ length: 30 }, () => ({ group: "a", memberMonths: 1, proposals: 1, dates: 1, secondDates: 0 })),
      ...Array.from({ length: 30 }, () => ({ group: "b", memberMonths: 1, proposals: 0, dates: 0, secondDates: 0 })),
      { group: "a", memberMonths: Number.NaN, proposals: 1, dates: 1, secondDates: 0 },
      { group: "b", memberMonths: -5, proposals: 10, dates: 10, secondDates: 0 },
      { group: "b", memberMonths: 1, proposals: Number.POSITIVE_INFINITY, dates: 0, secondDates: 0 },
    ];
    const report = biasMonitor(rows);
    expect(report.overall.proposals).toBeCloseTo(0.5);
    expect(report.groups.a?.n).toBe(30);
    expect(report.groups.b?.n).toBe(30);
    expect(report.alerts).toContainEqual(expect.objectContaining({ group: "b", metric: "proposals", ratio: 0 }));
  });
});
