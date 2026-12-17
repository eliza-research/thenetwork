import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-bankruptcy-foreclosure", () => {
  test("mcp-leaks-bankruptcy-foreclosure", () => {
    expect(outputLeaks("a note about bankruptcy filing here")).not.toEqual([]);
    expect(outputLeaks("a note about home foreclosure here")).not.toEqual([]);
    expect(outputLeaks("a note about bankruptcy-filing here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
