import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/love/biasMonitor.ts";

describe("biasMonitor group names", () => {
  test("a group named __proto__ is reported like any other group", () => {
    const report = biasMonitor([
      { group: "__proto__", memberMonths: 10, proposals: 1, dates: 0, secondDates: 0 },
      { group: "everyone-else", memberMonths: 10, proposals: 5, dates: 2, secondDates: 1 },
    ], { minN: 1 });
    expect(Object.hasOwn(report.groups, "__proto__")).toBe(true);
    expect(report.groups["__proto__"]?.n).toBe(1);
    expect(report.groups["__proto__"]?.rate.proposals).toBeCloseTo(0.1);
    expect(Object.keys(JSON.parse(JSON.stringify(report.groups))).sort()).toEqual(["__proto__", "everyone-else"]);
  });
});
