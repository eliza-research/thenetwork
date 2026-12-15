import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";

describe("eng-bias-monitor-corrupt-threshold", () => {
  test("eng-bias-monitor-corrupt-threshold", () => {
    const rows = [{ group: "a", memberMonths: 10, proposals: 0, dates: 0, secondDates: 0 }, { group: "b", memberMonths: 10, proposals: 10, dates: 0, secondDates: 0 }];
    expect(biasMonitor(rows, { minN: 1, threshold: Number.NaN }).alerts.length).toBeGreaterThan(0);
  });
});
