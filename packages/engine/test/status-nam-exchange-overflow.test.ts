import { describe, expect, test } from "vitest";
import { namExchangeCredit } from "../src/status.ts";

describe("namExchangeCredit overflow", () => {
  test("huge positive offers cap at 0.25 instead of overflowing to no credit", () => {
    expect(namExchangeCredit(1e200, 1e200, 1)).toBe(0.25);
    expect(namExchangeCredit(Infinity, 1, 1)).toBe(0.25);
  });
  test("ordinary and unusable offers are unchanged", () => {
    expect(namExchangeCredit(0.1, 0.1, 1)).toBeCloseTo(0.01);
    expect(namExchangeCredit(0, 1, 1)).toBe(0);
    expect(namExchangeCredit(NaN, 1, 1)).toBe(0);
  });
});
