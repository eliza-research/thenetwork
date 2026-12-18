import { describe, expect, test } from "vitest";
import { exchangePriceCompatible } from "../src/exchange.ts";
const item = (mode: string, priceCents: number | null) => ({ mode, priceCents }) as never;
describe("exchangePriceCompatible prices", () => {
  test("negative or non-finite prices never match", () => {
    expect(exchangePriceCompatible(item("sale", -500), item("sale", 100))).toBe(false);
    expect(exchangePriceCompatible(item("sale", 100), item("sale", Infinity))).toBe(false);
    expect(exchangePriceCompatible(item("sale", NaN), item("sale", 100))).toBe(false);
    expect(exchangePriceCompatible(item("swap", -1), item("swap", null))).toBe(false);
    expect(exchangePriceCompatible(item("sale", 100), item("sale", 100))).toBe(true);
    expect(exchangePriceCompatible(item("free", 0), item("sale", 100))).toBe(true);
  });
});
