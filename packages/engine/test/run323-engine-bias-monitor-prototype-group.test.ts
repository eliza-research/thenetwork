import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";

describe("engine-bias-monitor-prototype-group", () => {
  test("engine-bias-monitor-prototype-group", () => {
    const report = biasMonitor([{ group: "__proto__", memberMonths: 10, proposals: 1, dates: 0, secondDates: 0 }, { group: "a", memberMonths: 10, proposals: 2, dates: 0, secondDates: 0 }]); expect(Object.hasOwn(report.groups, "__proto__")).toBe(true); expect(report.groups["__proto__"]!.n).toBe(1);
    expect(biasMonitor([{ group: "a", memberMonths: 10, proposals: 2, dates: 1, secondDates: 0 }]).groups["a"]!.n).toBe(1);
  });
});
