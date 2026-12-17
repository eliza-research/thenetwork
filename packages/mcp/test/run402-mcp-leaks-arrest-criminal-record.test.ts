import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-arrest-criminal-record", () => {
  test("mcp-leaks-arrest-criminal-record", () => {
    expect(outputLeaks("a note about arrest record here")).not.toEqual([]);
    expect(outputLeaks("a note about criminal record here")).not.toEqual([]);
    expect(outputLeaks("a note about arrest-record here")).not.toEqual([]);
    expect(outputLeaks("a note about arrest_record here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
