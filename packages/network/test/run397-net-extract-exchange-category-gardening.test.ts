import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-gardening", () => {
  test("net-extract-exchange-category-gardening", () => {
    expect(validateUnderstood({ exchange: { category: "gardening" } }).exchange?.category).toBe("services");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
