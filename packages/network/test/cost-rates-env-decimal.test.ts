import { describe, expect, test } from "vitest";
import { costRatesFromEnv } from "../service/cost.ts";

describe("costRatesFromEnv decimal values", () => {
  test("a hex or exponent rate is refused instead of reinterpreted", () => {
    expect(() => costRatesFromEnv({ COST_SMS_USD: "0x10" })).toThrow(/COST_SMS_USD/);
    expect(() => costRatesFromEnv({ COST_BLOOIO_LINES: "1e2" })).toThrow(/COST_BLOOIO_LINES/);
    expect(() => costRatesFromEnv({ COST_SMS_USD: "0b101" })).toThrow(/COST_SMS_USD/);
  });
  test("a plain decimal rate still applies", () => {
    expect(costRatesFromEnv({ COST_SMS_USD: "0.25", COST_BLOOIO_LINES: "12" }).smsUsd).toBe(0.25);
    expect(costRatesFromEnv({ COST_SMS_USD: " 0.25 " }).smsUsd).toBe(0.25);
    expect(() => costRatesFromEnv({ COST_SMS_USD: "-1" })).toThrow(/COST_SMS_USD/);
  });
});
