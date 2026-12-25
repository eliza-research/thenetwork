import { describe, expect, test } from "vitest";
import { costRatesFromEnv } from "../service/cost.ts";

describe("costRatesFromEnv line count", () => {
  test("a fractional or non-decimal line count is refused", () => {
    expect(() => costRatesFromEnv({ COST_BLOOIO_LINES: "2.5" })).toThrow(/COST_BLOOIO_LINES/);
    expect(() => costRatesFromEnv({ COST_BLOOIO_LINES: "0x10" })).toThrow(/COST_BLOOIO_LINES/);
    expect(() => costRatesFromEnv({ COST_BLOOIO_LINES: "1e3" })).toThrow(/COST_BLOOIO_LINES/);
  });

  test("whole line counts and dollar rates keep their reading", () => {
    expect(costRatesFromEnv({ COST_BLOOIO_LINES: "3" }).blooioLines).toBe(3);
    expect(costRatesFromEnv({ COST_BLOOIO_LINES: "0" }).blooioLines).toBe(0);
    expect(costRatesFromEnv({ COST_SMS_USD: "0.25" }).smsUsd).toBe(0.25);
    expect(costRatesFromEnv({}).blooioLines).toBeGreaterThan(0);
  });
});
