import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-tickets", () => {
  test("net-extract-exchange-category-tickets", () => {
    expect(validateUnderstood({ exchange: { category: "tickets" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
