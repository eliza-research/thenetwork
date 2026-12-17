import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-games", () => {
  test("net-extract-exchange-category-games", () => {
    expect(validateUnderstood({ exchange: { category: "games" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
