import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-plants", () => {
  test("net-extract-exchange-category-plants", () => {
    expect(validateUnderstood({ exchange: { category: "plants" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
