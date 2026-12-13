import { describe, expect, it } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";
describe("biasMonitor group keys and counts", () => {
  it("keeps a __proto__ group and stays finite with a NaN row", () => {
    const report = biasMonitor([
      { group: "__proto__", memberMonths: 10, proposals: 5, dates: 2, secondDates: 1 },
      { group: "a", memberMonths: Number.NaN, proposals: Number.NaN, dates: -3, secondDates: 0 },
    ]);
    expect(Object.hasOwn(report.groups, "__proto__")).toBe(true);
    expect(report.groups["__proto__"]?.n).toBe(1);
    expect(Number.isFinite(report.overall.proposals)).toBe(true);
    expect(report.groups["a"]?.memberMonths).toBe(0);
  });
});
