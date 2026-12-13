import { describe, expect, test } from "vitest";
import { EXCHANGE_HOUSING_MIN_MONTHLY_CENTS, exchangeHousingPricePlausible, MUNICIPAL_CHILDCARE_DIRECTORIES, MUNICIPAL_TRANSIT_DIRECTORIES } from "../src/exchange.ts";

describe("exchange exported tables are frozen", () => {
  test("the anti-scam floor cannot be lowered through the export", () => {
    expect(Object.isFrozen(EXCHANGE_HOUSING_MIN_MONTHLY_CENTS)).toBe(true);
    expect(Object.isFrozen(MUNICIPAL_CHILDCARE_DIRECTORIES)).toBe(true);
    expect(Object.isFrozen(MUNICIPAL_TRANSIT_DIRECTORIES)).toBe(true);
    try { (EXCHANGE_HOUSING_MIN_MONTHLY_CENTS as Record<string, number>).nyc = 0; } catch { /* frozen */ }
    expect(EXCHANGE_HOUSING_MIN_MONTHLY_CENTS.nyc).toBe(70_000);
    expect(exchangeHousingPricePlausible({ category: "housing", subCategory: "housing_apt", mode: "paid_in_person", city: "nyc", priceCents: 100 })).toBe(false);
  });
});
