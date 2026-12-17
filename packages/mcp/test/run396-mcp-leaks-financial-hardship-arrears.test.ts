import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-financial-hardship-arrears", () => {
  test("mcp-leaks-financial-hardship-arrears", () => {
    expect(outputLeaks("a note about financial hardship here")).not.toEqual([]);
    expect(outputLeaks("a note about payment arrears here")).not.toEqual([]);
    expect(outputLeaks("a note about financial-hardship here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
