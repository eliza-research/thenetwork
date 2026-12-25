import { describe, expect, test } from "vitest";
import type { ExchangeItem } from "@thenetwork/core";
import { exchangeWindowsCompatible } from "../src/exchange.ts";

const item = (fields: Partial<ExchangeItem>): ExchangeItem => fields as ExchangeItem;

describe("exchangeWindowsCompatible inverted windows", () => {
  test("a window that ends at or before it starts lines up with nothing", () => {
    expect(exchangeWindowsCompatible(item({ availableFrom: 10, availableTo: 5 }), item({}))).toBe(false);
    expect(exchangeWindowsCompatible(item({}), item({ availableFrom: 10, availableTo: 10 }))).toBe(false);
    expect(exchangeWindowsCompatible(item({ availableFrom: 10, availableTo: 5 }), item({ availableFrom: 0, availableTo: 20 }))).toBe(false);
  });

  test("ordinary, one-sided and disjoint windows keep their answer", () => {
    expect(exchangeWindowsCompatible(item({ availableFrom: 0, availableTo: 10 }), item({ availableFrom: 5, availableTo: 15 }))).toBe(true);
    expect(exchangeWindowsCompatible(item({ availableFrom: 0, availableTo: 10 }), item({}))).toBe(true);
    expect(exchangeWindowsCompatible(item({ availableFrom: 0, availableTo: 10 }), item({ availableFrom: 20, availableTo: 30 }))).toBe(false);
    expect(exchangeWindowsCompatible(item({}), item({}))).toBe(true);
  });
});
