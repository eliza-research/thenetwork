import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-transport", () => {
  test("net-extract-exchange-category-transport", () => {
    expect(validateUnderstood({ exchange: { category: "transport" } }).exchange?.category).toBe("services");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
