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

describe("exchangeWindowsCompatible one-sided windows", () => {
  test("a lone start or end bound excludes a window on the other side of it", () => {
    expect(exchangeWindowsCompatible(
      item({ availableFrom: 10 * DAY }), item({ availableFrom: 0, availableTo: DAY }))).toBe(false);
    expect(exchangeWindowsCompatible(
      item({ availableTo: 0 }), item({ availableFrom: 10 * DAY, availableTo: 11 * DAY }))).toBe(false);
    expect(exchangeWindowsCompatible(
      item({ availableFrom: 10 * DAY, availableTo: 0 }), item({}))).toBe(false);
  });

  test("an event date outside the other window does not line up", () => {
    expect(exchangeWindowsCompatible(
      item({ eventDate: 10 * DAY }), item({ availableFrom: 0, availableTo: DAY }))).toBe(false);
    expect(exchangeWindowsCompatible(
      item({ availableFrom: 0, availableTo: DAY }), item({ eventDate: 10 * DAY }))).toBe(false);
  });

  test("overlapping bounds and an event inside the window stay compatible", () => {
    expect(exchangeWindowsCompatible(
      item({ availableFrom: 0 }), item({ availableFrom: DAY, availableTo: 2 * DAY }))).toBe(true);
    expect(exchangeWindowsCompatible(
      item({ eventDate: DAY / 2 }), item({ availableFrom: 0, availableTo: DAY }))).toBe(true);
    expect(exchangeWindowsCompatible(item({}), item({}))).toBe(true);
  });
});
