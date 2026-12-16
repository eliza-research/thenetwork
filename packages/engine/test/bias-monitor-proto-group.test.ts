import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";

describe("biasMonitor group named __proto__", () => {
  test("the group appears in the report instead of becoming its prototype", () => {
    const report = biasMonitor([
      { group: "__proto__", memberMonths: 10, proposals: 0, dates: 0, secondDates: 0 },
      { group: "other", memberMonths: 10, proposals: 10, dates: 5, secondDates: 1 },
    ], { minN: 1 });
    expect(Object.hasOwn(report.groups, "__proto__")).toBe(true);
    expect(report.groups["__proto__"]!.n).toBe(1);
    expect(report.min.proposals.group).toBe("__proto__");
  });
});
