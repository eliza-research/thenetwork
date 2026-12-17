import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-meal-ride-id", () => {
  test("mcp-leaks-meal-ride-id", () => {
    expect(outputLeaks("see meal_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("see ride_abc123 for details")).toContain("internal_id");
    expect(outputLeaks("a friendly note about dinner")).not.toContain("internal_id");
  });
});
