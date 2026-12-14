import { describe, expect, test } from "vitest";
import { namExchangeCredit } from "../src/status.ts";

describe("eng-status-nam-overflow", () => {
  test("eng-status-nam-overflow", () => {
    expect(namExchangeCredit(1e308, 1e308, 1)).toBe(0.25);
    expect(namExchangeCredit(0.1, 0.1, 1)).toBeCloseTo(0.01);
    expect(namExchangeCredit(0, 1, 1)).toBe(0);
  });
});
