import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-foster-care-adoption-records", () => {
  test("mcp-leaks-foster-care-adoption-records", () => {
    expect(outputLeaks("a note about foster care here")).not.toEqual([]);
    expect(outputLeaks("a note about adoption records here")).not.toEqual([]);
    expect(outputLeaks("a note about foster-care here")).not.toEqual([]);
    expect(outputLeaks("a note about foster_care here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
