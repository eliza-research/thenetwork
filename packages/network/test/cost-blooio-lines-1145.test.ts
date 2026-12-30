import { describe, expect, test } from "vitest";
import { costRatesFromEnv } from "../service/cost.ts";

describe("costRatesFromEnv Blooio lines", () => {
  test("a fractional line count is refused instead of accruing half a line", () => {
    expect(() => costRatesFromEnv({ COST_BLOOIO_LINES: "1.5" })).toThrow(/COST_BLOOIO_LINES/);
    expect(costRatesFromEnv({ COST_BLOOIO_LINES: "2" }).blooioLines).toBe(2);
    expect(costRatesFromEnv({ COST_BLOOIO_LINES: "0" }).blooioLines).toBe(0);
  });
});
