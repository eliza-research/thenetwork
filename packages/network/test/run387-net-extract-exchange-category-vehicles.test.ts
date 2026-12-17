import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-vehicles", () => {
  test("net-extract-exchange-category-vehicles", () => {
    expect(validateUnderstood({ exchange: { category: "vehicles" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
    expect(validateUnderstood({ exchange: { category: "vehicle" } }).exchange?.category).toBe("items"); expect(validateUnderstood({ exchange: { category: "rentals" } }).exchange?.category).toBe("rentals"); expect(validateUnderstood({ exchange: { category: "vehicles", priceCents: 500000 } }).exchange?.priceCents).toBe(500000); expect(() => validateUnderstood({ exchange: { category: "spaceships" } })).toThrow(/bad_exchange_category/);
  });
});
