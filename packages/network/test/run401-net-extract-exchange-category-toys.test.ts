import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-toys", () => {
  test("net-extract-exchange-category-toys", () => {
    expect(validateUnderstood({ exchange: { category: "toys" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
    expect(validateUnderstood({ exchange: { category: "Toys" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "toy" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: " toy " } }).exchange?.category).toBe("items");
  });
});
