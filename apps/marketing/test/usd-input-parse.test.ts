import { describe, expect, test } from "vitest";
import { parseUsdToCents } from "../web/format.ts";

describe("USD money inputs parse strictly to cents", () => {
  test("plain amounts convert exactly", () => {
    expect(parseUsdToCents("10000")).toBe(1_000_000);
    expect(parseUsdToCents("10.5")).toBe(1050);
    expect(parseUsdToCents("10.50")).toBe(1050);
    expect(parseUsdToCents("0.01")).toBe(1);
    expect(parseUsdToCents(".5")).toBe(50);
    expect(parseUsdToCents(" 12 ")).toBe(1200);
    expect(parseUsdToCents("0")).toBe(0);
  });

  test("empty, partial and over-precise amounts are refused, not defaulted", () => {
    // The old parseFloat(x) || default form turned "" into a $10,000
    // monthly budget and "12abc" into $12 without telling the operator.
    for (const bad of ["", " ", "abc", "12abc", "-5", "1.005", "2.675", "1e3", "1,000", "10.", "$12"]) {
      expect(parseUsdToCents(bad), bad).toBeNull();
    }
  });

  test("cents are exact where binary floating point is not", () => {
    // Math.round(Number.parseFloat("1.005") * 100) is 100 and
    // Math.round(Number.parseFloat("1.255") * 100) is 125, because both
    // products land just under the half cent in binary floating point:
    // over-precise amounts are refused here instead of mis-rounded.
    expect(parseUsdToCents("2.67")).toBe(267);
    expect(parseUsdToCents("2.68")).toBe(268);
  });
});
