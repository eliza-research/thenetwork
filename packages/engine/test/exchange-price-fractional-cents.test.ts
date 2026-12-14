import { describe, expect, test } from "vitest";
import { exchangePriceCompatible } from "../src/exchange.ts";

const item = (mode: string, priceCents: number | null) => ({ mode, priceCents }) as never;

describe("exchangePriceCompatible fractional cents", () => {
  test("a price that is not a whole number of cents is refused on either side", () => {
    expect(exchangePriceCompatible(item("paid_in_person", 100.5), item("paid_in_person", 100))).toBe(false);
    expect(exchangePriceCompatible(item("paid_in_person", 100), item("paid_in_person", 100.5))).toBe(false);
    expect(exchangePriceCompatible(item("swap", 0.5), item("swap", null))).toBe(false);
    expect(exchangePriceCompatible(item("free", 0.5), item("paid_in_person", 100))).toBe(false);
  });

  test("whole-cent prices keep their reading", () => {
    expect(exchangePriceCompatible(item("paid_in_person", 100), item("paid_in_person", 100))).toBe(true);
    expect(exchangePriceCompatible(item("paid_in_person", 200), item("paid_in_person", 100))).toBe(false);
    expect(exchangePriceCompatible(item("free", 0), item("paid_in_person", 100))).toBe(true);
    expect(exchangePriceCompatible(item("swap", null), item("swap", null))).toBe(true);
  });
});
