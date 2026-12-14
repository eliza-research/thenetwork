import { describe, expect, test } from "vitest";
import { REPORT_RATE } from "../src/apps/slop/behavior.ts";

describe("sim-behavior-report-rate-freeze", () => {
  test("sim-behavior-report-rate-freeze", () => {
    expect(Object.isFrozen(REPORT_RATE)).toBe(true); expect(() => { (REPORT_RATE as Record<string, number>).minor_contact = 0; }).toThrow(); expect(REPORT_RATE.minor_contact).toBe(0.3);
    expect(REPORT_RATE.financial_loss).toBe(0.9);
  });
});
