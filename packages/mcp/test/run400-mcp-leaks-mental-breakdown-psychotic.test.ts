import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-mental-breakdown-psychotic", () => {
  test("mcp-leaks-mental-breakdown-psychotic", () => {
    expect(outputLeaks("a note about mental breakdown here")).not.toEqual([]);
    expect(outputLeaks("a note about psychotic episode here")).not.toEqual([]);
    expect(outputLeaks("a note about mental-breakdown here")).not.toEqual([]);
    expect(outputLeaks("a note about mental_breakdown here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
