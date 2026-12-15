import { describe, expect, test } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";

describe("eng-bias-proto-group", () => {
  test("eng-bias-proto-group", () => {
    const row = (group: string) => ({ group, memberMonths: 10, proposals: 5, dates: 2, secondDates: 1 });
    const report = biasMonitor([row("__proto__"), row("a")]);
    expect(Object.keys(report.groups).sort()).toEqual(["__proto__", "a"]);
    expect(report.groups["__proto__"]!.n).toBe(1);
  });
});
