import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-cleaning", () => {
  test("net-extract-exchange-category-cleaning", () => {
    expect(validateUnderstood({ exchange: { category: "cleaning" } }).exchange?.category).toBe("services");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
