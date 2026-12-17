import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-vehicles", () => {
  test("net-extract-exchange-category-vehicles", () => {
    expect(validateUnderstood({ exchange: { category: "vehicles" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
