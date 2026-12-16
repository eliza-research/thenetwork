import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-tools", () => {
  test("net-extract-exchange-category-tools", () => {
    expect(validateUnderstood({ exchange: { category: "tools" } }).exchange?.category).toBe("items");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
