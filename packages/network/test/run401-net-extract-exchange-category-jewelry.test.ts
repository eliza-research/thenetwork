import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-jewelry", () => {
  test("net-extract-exchange-category-jewelry", () => {
    expect(validateUnderstood({ exchange: { category: "jewelry" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
    expect(validateUnderstood({ exchange: { category: "Jewelry" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "jewellery" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: " Jewellery " } }).exchange?.category).toBe("items");
  });
});
