import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-exchange-category-tutoring", () => {
  test("net-extract-exchange-category-tutoring", () => {
    expect(validateUnderstood({ exchange: { category: "tutoring" } }).exchange?.category).toBe("services");
    expect(validateUnderstood({ exchange: { category: "housing" } }).exchange?.category).toBe("housing");
  });
});
