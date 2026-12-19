import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/love/biasMonitor.ts";

describe("biasMonitor group names", () => {
  test("a group named __proto__ is an own entry and can be the minimum", () => {
    const report = biasMonitor(
      [
        { group: "__proto__", memberMonths: 10, proposals: 0, dates: 0, secondDates: 0 },
        { group: "other", memberMonths: 10, proposals: 10, dates: 5, secondDates: 1 },
      ],
      { minN: 1 },
    );
    expect(Object.hasOwn(report.groups, "__proto__")).toBe(true);
    expect(Object.keys(report.groups).sort()).toEqual(["__proto__", "other"]);
    expect(report.min.proposals).toEqual({ group: "__proto__", ratio: 0 });
  });

  test("ordinary groups are unchanged", () => {
    const report = biasMonitor(
      [{ group: "a", memberMonths: 10, proposals: 5, dates: 2, secondDates: 1 }],
      { minN: 1 },
    );
    expect(report.groups.a?.n).toBe(1);
    expect(report.groups.a?.memberMonths).toBe(10);
  });
});
