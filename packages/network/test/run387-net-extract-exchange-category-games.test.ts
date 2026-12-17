import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-games", () => {
  test("net-extract-exchange-category-games", () => {
    expect(validateUnderstood({ exchange: { category: "games" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
    expect(validateUnderstood({ exchange: { category: "game" } }).exchange?.category).toBe("items"); expect(validateUnderstood({ exchange: { category: "services" } }).exchange?.category).toBe("services"); expect(validateUnderstood({ exchange: { category: "rentals" } }).exchange?.category).toBe("rentals"); expect(validateUnderstood({ exchange: { category: "gigs" } }).exchange?.category).toBe("gigs"); expect(() => validateUnderstood({ exchange: { category: "spaceships" } })).toThrow(/bad_exchange_category/);
  });
});
