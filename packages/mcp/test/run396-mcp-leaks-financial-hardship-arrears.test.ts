import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-financial-hardship-arrears", () => {
  test("mcp-leaks-financial-hardship-arrears", () => {
    expect(outputLeaks("a note about financial hardship here")).not.toEqual([]);
    expect(outputLeaks("a note about payment arrears here")).not.toEqual([]);
    expect(outputLeaks("a note about financial-hardship here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about financial_hardship here")).not.toEqual([]);
    expect(outputLeaks("a note about payment_arrears here")).not.toEqual([]);
    expect(outputLeaks("a note about financial planning here")).toEqual([]);
    expect(outputLeaks("a note about payment received here")).toEqual([]);
  });
});
