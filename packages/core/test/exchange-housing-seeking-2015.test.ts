import { describe, expect, test } from "vitest";
import { exchangeHousingPricePlausible } from "../src/exchange.ts";

describe("Local Exchange housing price floor and seekers", () => {
  const sublet = {
    category: "housing",
    subCategory: "housing_sublet",
    mode: "paid_in_person",
    city: "nyc",
  } as const;

  test("a seeker's stated budget is not held to the listing floor", () => {
    expect(exchangeHousingPricePlausible({ ...sublet, side: "seeking", priceCents: 20_000 })).toBe(true);
    expect(exchangeHousingPricePlausible({ ...sublet, subCategory: "housing_apt", side: "seeking", priceCents: 20_000 })).toBe(true);
  });

  test("an offering listing below the floor still fails", () => {
    expect(exchangeHousingPricePlausible({ ...sublet, side: "offering", priceCents: 20_000 })).toBe(false);
    expect(exchangeHousingPricePlausible({ ...sublet, side: "offering", priceCents: 70_000 })).toBe(true);
  });
});
