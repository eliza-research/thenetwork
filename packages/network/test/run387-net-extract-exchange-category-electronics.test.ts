import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-electronics", () => {
  test("net-extract-exchange-category-electronics", () => {
    expect(validateUnderstood({ exchange: { category: "electronics" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
