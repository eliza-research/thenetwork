import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-substance-dependence", () => {
  test("mcp-leaks-substance-dependence", () => {
    expect(outputLeaks("a note about substance dependence here")).not.toEqual([]);
    expect(outputLeaks("a note about alcohol dependence here")).not.toEqual([]);
    expect(outputLeaks("a note about substance-dependence here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
