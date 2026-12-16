import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-furniture", () => {
  test("net-extract-exchange-category-furniture", () => {
    expect(validateUnderstood({ exchange: { category: "furniture" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
