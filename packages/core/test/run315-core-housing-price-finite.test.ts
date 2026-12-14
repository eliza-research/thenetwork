import { describe, expect, test } from "vitest";
import { exchangeHousingPricePlausible } from "../src/exchange.ts";

describe("core-housing-price-finite", () => {
  test("core-housing-price-finite", () => {
    expect(exchangeHousingPricePlausible({ category: "housing", subCategory: "housing_apt", mode: "paid_in_person", city: "nyc", priceCents: Infinity })).toBe(false);
  });
});
