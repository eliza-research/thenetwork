import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-food-housing-insecurity", () => {
  test("mcp-leaks-food-housing-insecurity", () => {
    expect(outputLeaks("a note about food insecurity here")).not.toEqual([]);
    expect(outputLeaks("a note about housing insecurity here")).not.toEqual([]);
    expect(outputLeaks("a note about food-insecurity here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
