import { describe, expect, test } from "vitest";
import { exchangeCategoryMatchesSubCategory } from "../src/exchange.ts";

describe("core-exchange-category-case", () => {
  test("core-exchange-category-case", () => {
    expect(exchangeCategoryMatchesSubCategory(" Housing ", "HOUSING_APT")).toBe(true); expect(exchangeCategoryMatchesSubCategory("items", " Items_Free ")).toBe(true);
    expect(exchangeCategoryMatchesSubCategory("housing", "items_free")).toBe(false);
  });
});
