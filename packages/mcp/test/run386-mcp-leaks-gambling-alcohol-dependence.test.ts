import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-gambling-alcohol-dependence", () => {
  test("mcp-leaks-gambling-alcohol-dependence", () => {
    expect(outputLeaks("a note about gambling addiction here")).not.toEqual([]);
    expect(outputLeaks("a note about alcohol dependence here")).not.toEqual([]);
    expect(outputLeaks("a note about gambling-addiction here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
