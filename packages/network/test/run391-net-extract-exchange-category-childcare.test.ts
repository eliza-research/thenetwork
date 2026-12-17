import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-childcare", () => {
  test("net-extract-exchange-category-childcare", () => {
    expect(validateUnderstood({ exchange: { category: "childcare" } }).exchange?.category).toBe("services");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
