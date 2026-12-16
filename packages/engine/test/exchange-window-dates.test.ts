import { describe, expect, test } from "vitest";
import type { ExchangeItem } from "@thenetwork/core";
import { exchangeWindowsCompatible } from "../src/exchange.ts";

const DAY = 86_400_000;
const item = (overrides: Partial<ExchangeItem>): ExchangeItem => ({
  id: "ex1", ref: "ex1", appId: "ntwrk",
  memberId: "m1" as ExchangeItem["memberId"],
  side: "offering", category: "items", subCategory: "items_general",
  mode: "paid_in_person", title: "Bike", summary: "Bike", city: "nyc",
  priceCents: 10000, tags: [], status: "active", renewalCount: 0,
  expiresAt: 9999999999999, createdAt: 0, updatedAt: 0,
  ...overrides,
});

describe("exchangeWindowsCompatible date bounds", () => {
  test("NaN event dates are incompatible", () => {
    expect(exchangeWindowsCompatible(item({ eventDate: NaN }), item({ eventDate: 0 }))).toBe(false);
    expect(exchangeWindowsCompatible(item({ eventDate: Infinity }), item({ eventDate: Infinity }))).toBe(false);
  });

  test("NaN availability windows are incompatible", () => {
    const a = item({ availableFrom: NaN, availableTo: NaN });
    const b = item({ availableFrom: 0, availableTo: DAY });
    expect(exchangeWindowsCompatible(a, b)).toBe(false);
  });

  test("finite aligned dates stay compatible, distant ones do not", () => {
    expect(exchangeWindowsCompatible(item({ eventDate: 0 }), item({ eventDate: DAY / 2 }))).toBe(true);
    expect(exchangeWindowsCompatible(item({ eventDate: 0 }), item({ eventDate: 3 * DAY }))).toBe(false);
    expect(exchangeWindowsCompatible(item({}), item({}))).toBe(true);
  });
});
