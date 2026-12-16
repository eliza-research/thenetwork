import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-vehicle", () => {
  test("net-extract-exchange-category-vehicle", () => {
    expect(validateUnderstood({ exchange: { category: "vehicle" } }).exchange?.category).toBe("rentals");
    expect(validateUnderstood({ exchange: { category: "items" } }).exchange?.category).toBe("items");
  });
});
