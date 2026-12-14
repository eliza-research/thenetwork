import { describe, expect, test } from "vitest";
import { exchangeHousingPricePlausible } from "../src/exchange.ts";

describe("core-exchange-housing-fractional-cents", () => {
  test("core-exchange-housing-fractional-cents", () => {
    const item = { category: "housing", subCategory: "housing_apt", mode: "paid_in_person", city: "nyc" } as const; expect(exchangeHousingPricePlausible({ ...item, priceCents: 70000.5 })).toBe(false); expect(exchangeHousingPricePlausible({ ...item, priceCents: Number.NaN })).toBe(false);
    expect(exchangeHousingPricePlausible({ ...item, priceCents: 70000 })).toBe(true); expect(exchangeHousingPricePlausible({ ...item, priceCents: 69999 })).toBe(false);
  });
});
