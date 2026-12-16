import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-apartment", () => {
  test("net-extract-exchange-category-apartment", () => {
    expect(validateUnderstood({ exchange: { category: "apartment" } }).exchange?.category).toBe("housing");
    expect(validateUnderstood({ exchange: { category: "items" } }).exchange?.category).toBe("items");
  });
});
