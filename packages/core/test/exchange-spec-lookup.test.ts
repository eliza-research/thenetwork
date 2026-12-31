import { describe, expect, test } from "vitest";
import {
  exchangeHousingPricePlausible,
  toSpecExchangeCategory,
  toSpecExchangeMode,
  toSpecExchangeSide,
  toSpecExchangeSubCategory,
} from "../src/exchange.ts";

describe("exchange spec slug lookup", () => {
  test("an untyped slug naming an Object member is refused, not resolved to the inherited member", () => {
    expect(() => toSpecExchangeCategory("constructor" as never)).toThrow(RangeError);
    expect(() => toSpecExchangeSubCategory("toString" as never)).toThrow(RangeError);
    expect(() => toSpecExchangeMode("hasOwnProperty" as never)).toThrow(RangeError);
    expect(() => toSpecExchangeSide("valueOf" as never)).toThrow(RangeError);
  });

  test("known slugs still map to their spec values", () => {
    expect(toSpecExchangeCategory("housing")).toBe("ExHousing");
    expect(toSpecExchangeSubCategory("housing_apt")).toBe("SubHousingApt");
    expect(toSpecExchangeMode("free")).toBe("ExFree");
    expect(toSpecExchangeSide("offering")).toBe("ExOffering");
  });

  test("an untyped city naming an Object member falls back to the default housing floor", () => {
    const item = {
      category: "housing",
      subCategory: "housing_apt",
      mode: "paid_in_person",
      city: "constructor" as never,
    } as const;
    expect(exchangeHousingPricePlausible({ ...item, priceCents: 46_000 })).toBe(true);
    expect(exchangeHousingPricePlausible({ ...item, priceCents: 44_000 })).toBe(false);
  });
});
