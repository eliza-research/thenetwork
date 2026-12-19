import { expect, test } from "vitest";
import { namExchangeCredit } from "../src/status.ts";

test("an overflowing exchange credit is capped, not zeroed", () => {
  expect(namExchangeCredit(1e308, 1e308, 1)).toBe(0.25);
  expect(namExchangeCredit(Infinity, 1, 1)).toBe(0.25);
  expect(namExchangeCredit(0.5, 0.5, 0.4)).toBeCloseTo(0.1);
  expect(namExchangeCredit(0, 1, 1)).toBe(0);
});
