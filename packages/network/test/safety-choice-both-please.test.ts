import { describe, expect, test } from "vitest";
import { checkInSafetyChoice } from "../src/reports.ts";
describe("checkInSafetyChoice both please", () => {
  test("please-tailed both reads as report and block", () => {
    expect(checkInSafetyChoice("do both please")).toMatchObject({ report: true, block: true });
    expect(checkInSafetyChoice("both of them please")).toMatchObject({ report: true, block: true });
    expect(checkInSafetyChoice("neither please").declines).toBe(true);
  });
});
