import { expect, test } from "vitest";
import { formatMoney } from "../src/constants.ts";

test("a non-finite cent amount formats as zero, not $NaN or $Infinity", () => {
  expect(formatMoney(Number.NaN)).toBe("$0.00");
  expect(formatMoney(Number.POSITIVE_INFINITY)).toBe("$0.00");
  expect(formatMoney(Number.NEGATIVE_INFINITY, "EUR")).toBe("€0.00");
  expect(formatMoney(12345)).toBe("$123.45");
});
