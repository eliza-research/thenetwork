import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-instruments", () => {
  test("net-extract-exchange-category-instruments", () => {
    expect(validateUnderstood({ exchange: { category: "instruments" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
