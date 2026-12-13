import { describe, expect, test } from "vitest";
import { formatMoney } from "../src/constants.ts";

describe("formatMoney fractional cents", () => {
  test("half cents round up consistently", () => {
    expect(formatMoney(100.5)).toBe("$1.01");
    expect(formatMoney(1050.5)).toBe("$10.51");
    expect(formatMoney(1050)).toBe("$10.50");
    expect(formatMoney(1099.4)).toBe("$10.99");
  });
});
