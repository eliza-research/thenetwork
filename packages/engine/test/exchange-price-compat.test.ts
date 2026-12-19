import { describe, expect, test } from "vitest";
import type { ExchangeItem } from "@thenetwork/core";
import { exchangePriceCompatible } from "../src/exchange.ts";

function item(overrides: Partial<ExchangeItem>): ExchangeItem {
  return {
    id: "ex1",
    ref: "ex1",
    appId: "ntwrk",
    memberId: "m1" as ExchangeItem["memberId"],
    side: "offering",
    category: "items",
    subCategory: "items_general",
    mode: "paid_in_person",
    title: "Bike",
    summary: "Bike",
    city: "nyc",
    priceCents: 10000,
    tags: [],
    status: "active",
    renewalCount: 0,
    expiresAt: 9999999999999,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe("exchangePriceCompatible: seeker budget $0", () => {
  test("swap seeker ($0) vs paid offer $500 -> false (DEFECT)", () => {
    const offer = item({ mode: "paid_in_person", priceCents: 50000 });
    const seek = item({ side: "seeking", mode: "swap", priceCents: 0 });
    expect(exchangePriceCompatible(offer, seek)).toBe(false);
  });

  test("iso seeker budget $0 vs paid offer $100 -> false", () => {
    const offer = item({ mode: "paid_in_person", priceCents: 10000 });
    const seek = item({ side: "seeking", mode: "iso", priceCents: 0 });
    expect(exchangePriceCompatible(offer, seek)).toBe(false);
  });

  test("free offer $0 vs paid seeker budget $500 -> true", () => {
    const offer = item({ mode: "free", priceCents: 0 });
    const seek = item({ side: "seeking", mode: "paid_in_person", priceCents: 50000 });
    expect(exchangePriceCompatible(offer, seek)).toBe(true);
  });

  test("paid offer $100 vs paid seeker budget $100 -> true", () => {
    const offer = item({ mode: "paid_in_person", priceCents: 10000 });
    const seek = item({ side: "seeking", mode: "paid_in_person", priceCents: 10000 });
    expect(exchangePriceCompatible(offer, seek)).toBe(true);
  });

  test("paid offer $200 vs paid seeker budget $100 -> false (di atas toleransi 25%)", () => {
    const offer = item({ mode: "paid_in_person", priceCents: 20000 });
    const seek = item({ side: "seeking", mode: "paid_in_person", priceCents: 10000 });
    expect(exchangePriceCompatible(offer, seek)).toBe(false);
  });

  test("swap vs swap -> true", () => {
    const offer = item({ mode: "swap", priceCents: 0 });
    const seek = item({ side: "seeking", mode: "swap", priceCents: 0 });
    expect(exchangePriceCompatible(offer, seek)).toBe(true);
  });

  test("paid offer $100 vs seeker budget null (tidak diketahui) -> true", () => {
    const offer = item({ mode: "paid_in_person", priceCents: 10000 });
    const seek = item({ side: "seeking", mode: "paid_in_person", priceCents: null });
    expect(exchangePriceCompatible(offer, seek)).toBe(true);
  });

  test("paid-mode offer $0 vs seeker budget $500 -> true (offer gratis secara efek)", () => {
    const offer = item({ mode: "paid_in_person", priceCents: 0 });
    const seek = item({ side: "seeking", mode: "paid_in_person", priceCents: 50000 });
    expect(exchangePriceCompatible(offer, seek)).toBe(true);
  });
});
